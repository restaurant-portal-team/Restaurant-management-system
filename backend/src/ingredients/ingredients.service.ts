import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { InvalidNameError, normalizeName } from '../common/name-normalization.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { syncStockAlerts } from '../stock-alerts/stock-alert-sync.js';
import { isTransientDbError } from '../tables/tables.service.js';
import type { CreateIngredientDto, UpdateIngredientDto } from './dto/ingredients.dto.js';
import {
  INGREDIENT_NAME_MAX,
  INGREDIENT_VIEW_SELECT,
  type IngredientView,
  MAX_INGREDIENTS,
  toIngredientView,
} from './ingredients.types.js';
import { decimalToThousandths, type IngredientUnit, parseQuantity, QuantityError } from './quantity.js';

type Tx = Prisma.TransactionClient;

export const INGREDIENT_NOT_FOUND_MESSAGE = 'Ingredient not found.';
export const DUPLICATE_NAME_MESSAGE = 'An ingredient with this name already exists.';
export const INGREDIENT_LIMIT_MESSAGE = `The restaurant can have at most ${MAX_INGREDIENTS} ingredients (including archived ones).`;
export const UNIT_LOCKED_MESSAGE =
  'The unit can only be changed while the ingredient has zero stock and has never been used in stock movements, recipes or orders.';
export const ARCHIVE_BLOCKED_MESSAGE =
  'This ingredient is used in a recipe. Remove it from every recipe before archiving.';
export const EMPTY_UPDATE_MESSAGE = 'Provide at least one of name, unit, minimumStock or isArchived.';
export const NAME_MESSAGE = `name must be 1-${INGREDIENT_NAME_MAX} characters without control characters`;
export const BUSY_MESSAGE = 'Ingredients are being updated by another request. Please try again.';

/** Transaction-scoped advisory lock serialising ingredient creation (two-int key space). */
export const CREATE_LOCK: readonly [number, number] = [20261203, 7];
const NAME_INDEX = 'ingredients_name_key_key';
const TX_OPTIONS = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 } as const;

/** NFC (decision I1), then the shared F02 normalisation (trim, collapse whitespace, no control characters). */
export function normalizeIngredientName(raw: string): { name: string; nameKey: string } {
  try {
    return normalizeName(raw.normalize('NFC'), INGREDIENT_NAME_MAX);
  } catch (error: unknown) {
    if (error instanceof InvalidNameError) throw new BadRequestException(NAME_MESSAGE);
    throw error;
  }
}

function quantity(value: unknown, unit: IngredientUnit, field: string) {
  try {
    return parseQuantity(value, unit, field);
  } catch (error: unknown) {
    if (error instanceof QuantityError) throw new BadRequestException(error.message);
    throw error;
  }
}

function isNameConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || (error as { code?: unknown }).code !== 'P2002') return false;
  const meta = (
    error as { meta?: { driverAdapterError?: { cause?: { constraint?: { index?: unknown; fields?: unknown } } } } }
  ).meta;
  const constraint = meta?.driverAdapterError?.cause?.constraint;
  const fields = Array.isArray(constraint?.fields) ? (constraint.fields as unknown[]) : [];
  return constraint?.index === NAME_INDEX || fields.includes('name_key') || fields.includes('"name_key"');
}

function mapWriteError(error: unknown): unknown {
  if (isNameConflict(error)) return new ConflictException(DUPLICATE_NAME_MESSAGE);
  if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002') {
    return new Error('Unexpected unique constraint violation on ingredients');
  }
  if (isTransientDbError(error)) return new ServiceUnavailableException(BUSY_MESSAGE);
  return error;
}

interface LockedRow {
  unit: IngredientUnit;
  stock: string;
  minimum: string;
  is_archived: boolean;
}

/**
 * F07 Owner ingredient catalog (human-approved 2026-12-07).
 *
 * - Create: one READ COMMITTED interactive transaction: lock_timeout, advisory lock CREATE_LOCK, count (limit 1000 incl.
 *   archived - an APPLICATION-level invariant), insert the ingredient and, if initial stock > 0, its INITIAL_STOCK
 *   movement. Either both rows exist or neither.
 * - Update: one transaction that first locks the ingredient row (SELECT ... FOR UPDATE, see the row-locking protocol in
 *   ingredients.types.ts), then checks unit-change and archive rules against current data and writes.
 * - Stock is never changed here (F08 adjustments only).
 * - F17: create, minimum and archive changes update the low-stock alert in the same transaction.
 * Logging: action, actor id, ingredient id, request id, changed field names. Never names or quantities.
 */
@Injectable()
export class IngredientsService {
  private readonly logger = new Logger('Ingredients');

  constructor(private readonly prisma: PrismaService) {}

  async list(): Promise<IngredientView[]> {
    const rows = await this.prisma.ingredient.findMany({
      select: INGREDIENT_VIEW_SELECT,
      orderBy: [{ nameKey: 'asc' }, { id: 'asc' }],
      take: MAX_INGREDIENTS * 2,
    });
    return rows.map(toIngredientView);
  }

  async create(dto: CreateIngredientDto, actor: AuthenticatedStaff, requestId?: string): Promise<IngredientView> {
    const { name, nameKey } = normalizeIngredientName(dto.name);
    const initial = quantity(dto.initialStock ?? '0', dto.unit, 'initialStock');
    const minimum = quantity(dto.minimumStock, dto.unit, 'minimumStock');
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CREATE_LOCK[0]}::int4, ${CREATE_LOCK[1]}::int4)`;
        if ((await tx.ingredient.count()) >= MAX_INGREDIENTS) throw new ConflictException(INGREDIENT_LIMIT_MESSAGE);
        const created = await tx.ingredient.create({
          data: { name, nameKey, unit: dto.unit, stockQuantity: initial.text, minimumStock: minimum.text },
          select: { id: true },
        });
        if (initial.thousandths > 0n) {
          await tx.inventoryMovement.create({
            data: {
              ingredientId: created.id,
              type: 'INITIAL_STOCK',
              quantityDelta: initial.text,
              balanceAfter: initial.text,
              actorId: actor.id,
            },
            select: { id: true },
          });
        }
        await syncStockAlerts(tx, [created.id], 'INITIAL');
        return tx.ingredient.findUniqueOrThrow({ where: { id: created.id }, select: INGREDIENT_VIEW_SELECT });
      }, TX_OPTIONS);
      this.audit(
        'ingredient_created',
        actor,
        row.id,
        requestId,
        `unit=${row.unit} initial_stock=${initial.thousandths > 0n ? 'yes' : 'no'}`,
      );
      return toIngredientView(row);
    } catch (error: unknown) {
      throw mapWriteError(error);
    }
  }

  async update(
    id: string,
    dto: UpdateIngredientDto,
    actor: AuthenticatedStaff,
    requestId?: string,
  ): Promise<IngredientView> {
    if (
      dto.name === undefined &&
      dto.unit === undefined &&
      dto.minimumStock === undefined &&
      dto.isArchived === undefined
    ) {
      throw new BadRequestException(EMPTY_UPDATE_MESSAGE);
    }
    const normalized = dto.name === undefined ? undefined : normalizeIngredientName(dto.name);
    try {
      const { row, changed, archivedChange } = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
        const current = (
          await tx.$queryRaw<LockedRow[]>`
            SELECT unit::text AS unit, stock_quantity::text AS stock, minimum_stock::text AS minimum, is_archived
              FROM ingredients WHERE id = ${id}::uuid FOR UPDATE`
        )[0];
        if (current === undefined) throw new NotFoundException(INGREDIENT_NOT_FOUND_MESSAGE);

        const data: Prisma.IngredientUpdateInput = {};
        const changed: string[] = [];
        let archivedChange: boolean | null = null;
        const unitChange = dto.unit !== undefined && dto.unit !== current.unit;
        const effectiveUnit = dto.unit ?? current.unit;

        if (unitChange && !(await this.unitChangeAllowed(tx, id, current.stock))) {
          throw new ConflictException(UNIT_LOCKED_MESSAGE);
        }
        if (unitChange) {
          data.unit = effectiveUnit;
          changed.push('unit');
        }
        if (dto.minimumStock !== undefined) {
          const minimum = quantity(dto.minimumStock, effectiveUnit, 'minimumStock');
          if (minimum.thousandths !== decimalToThousandths(current.minimum)) {
            data.minimumStock = minimum.text;
            changed.push('minimumStock');
          }
        } else if (unitChange && effectiveUnit === 'PCS' && decimalToThousandths(current.minimum) % 1000n !== 0n) {
          // The stored minimum must remain valid for the new unit.
          throw new BadRequestException('minimumStock must be a whole number for PCS.');
        }
        if (normalized !== undefined) {
          const existing = await tx.ingredient.findUniqueOrThrow({ where: { id }, select: { name: true } });
          if (normalized.name !== existing.name) {
            data.name = normalized.name;
            data.nameKey = normalized.nameKey;
            changed.push('name');
          }
        }
        if (dto.isArchived !== undefined && dto.isArchived !== current.is_archived) {
          if (dto.isArchived && (await tx.recipeIngredient.count({ where: { ingredientId: id } })) > 0) {
            throw new ConflictException(ARCHIVE_BLOCKED_MESSAGE);
          }
          data.isArchived = dto.isArchived;
          archivedChange = dto.isArchived;
        }
        // F08 stock-version protocol: unit, minimum stock and archive status affect stock-operation previews, so an
        // actual change of any of them invalidates outstanding F08 forms. Name-only changes do not.
        if (unitChange || data.minimumStock !== undefined || archivedChange !== null) {
          data.stockVersion = { increment: 1 };
        }
        if (changed.length > 0 || archivedChange !== null) {
          await tx.ingredient.update({ where: { id }, data, select: { id: true } });
        }
        // F17: only the minimum and the archive flag can change the alert state here (stock is never changed).
        if (data.minimumStock !== undefined || archivedChange !== null) {
          await syncStockAlerts(tx, [id], archivedChange === null ? 'MINIMUM' : 'ARCHIVE');
        }
        const row = await tx.ingredient.findUniqueOrThrow({ where: { id }, select: INGREDIENT_VIEW_SELECT });
        return { row, changed, archivedChange };
      }, TX_OPTIONS);
      if (changed.length > 0) this.audit('ingredient_updated', actor, id, requestId, `fields=${changed.join(',')}`);
      if (archivedChange !== null) {
        this.audit(archivedChange ? 'ingredient_archived' : 'ingredient_unarchived', actor, id, requestId);
      }
      return toIngredientView(row);
    } catch (error: unknown) {
      throw mapWriteError(error);
    }
  }

  /** Decision I4 (corrected): stock = 0 and no movement (incl. INITIAL_STOCK), recipe or order requirement. */
  private async unitChangeAllowed(tx: Tx, id: string, stock: string): Promise<boolean> {
    if (decimalToThousandths(stock) !== 0n) return false;
    // Sequential: one interactive transaction uses one connection.
    if ((await tx.inventoryMovement.count({ where: { ingredientId: id } })) > 0) return false;
    if ((await tx.recipeIngredient.count({ where: { ingredientId: id } })) > 0) return false;
    return (await tx.orderIngredientRequirement.count({ where: { ingredientId: id } })) === 0;
  }

  private audit(action: string, actor: AuthenticatedStaff, targetId: string, requestId?: string, detail = ''): void {
    this.logger.log(
      `${action} actor=${actor.id} target=${targetId}${detail ? ` ${detail}` : ''} [${requestId ?? '-'}]`,
    );
  }
}
