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
import {
  decimalToThousandths,
  fromThousandths,
  type IngredientUnit,
  parseQuantity,
  QUANTITY_MAX_THOUSANDTHS,
  QuantityError,
  stockStatus,
} from '../ingredients/quantity.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { syncStockAlerts } from '../stock-alerts/stock-alert-sync.js';
import { isTransientDbError } from '../tables/tables.service.js';
import type { CreateAdjustmentDto, ListMovementsQuery } from './dto/inventory.dto.js';
import {
  type AdjustmentResult,
  decodeCursor,
  encodeCursor,
  HISTORY_LIMIT_DEFAULT,
  HISTORY_LIMIT_MAX,
  type MovementType,
  type MovementView,
  REASON_MAX,
  type StockSummary,
} from './inventory.types.js';
import { type CanonicalAdjustment, parseIdempotencyKey, requestHash } from './request-hash.js';

type Tx = Prisma.TransactionClient;

export const KEY_REQUIRED_MESSAGE = 'An Idempotency-Key header with a UUID is required.';
export const KEY_REUSED_MESSAGE = 'This Idempotency-Key was already used for a different request.';
export const STALE_MESSAGE = 'The stock changed since you loaded it. Review the current stock and try again.';
export const ARCHIVED_MESSAGE = 'This ingredient is archived. Unarchive it before changing its stock.';
export const INSUFFICIENT_MESSAGE = 'Not enough stock for this waste entry.';
export const LIMIT_MESSAGE = 'The resulting stock would exceed 10,000,000.';
export const NO_CHANGE_MESSAGE = 'The counted stock equals the current stock; nothing to correct.';
export const INGREDIENT_NOT_FOUND_MESSAGE = 'Ingredient not found.';
export const BUSY_MESSAGE = 'Stock is being updated by another request. Please try again.';

const IDEMPOTENCY_INDEX = 'inventory_movements_idempotency_key_key';
const TX_OPTIONS = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 } as const;
const MAX_VERSION = 9_223_372_036_854_775_807n;

const MOVEMENT_SELECT = {
  id: true,
  ingredientId: true,
  type: true,
  quantityDelta: true,
  balanceAfter: true,
  reason: true,
  orderId: true,
  createdAt: true,
  requestHash: true,
  ingredient: { select: { name: true, unit: true } },
  actor: { select: { id: true, fullName: true } },
} as const satisfies Prisma.InventoryMovementSelect;

const SUMMARY_SELECT = {
  id: true,
  name: true,
  unit: true,
  stockQuantity: true,
  minimumStock: true,
  isArchived: true,
  stockVersion: true,
} as const satisfies Prisma.IngredientSelect;

type DecimalLike = { toFixed(digits: number): string } | string;

/** Signed canonical decimal text for a DECIMAL(12,3) delta. */
function signedText(value: DecimalLike): string {
  const text = typeof value === 'string' ? value : value.toFixed(3);
  const negative = text.startsWith('-');
  const magnitude = decimalToThousandths(negative ? text.slice(1) : text);
  return `${negative ? '-' : ''}${fromThousandths(magnitude)}`;
}

function toSummary(row: {
  id: string;
  name: string;
  unit: IngredientUnit;
  stockQuantity: DecimalLike;
  minimumStock: DecimalLike;
  isArchived: boolean;
  stockVersion: bigint | string;
}): StockSummary {
  const stock = decimalToThousandths(row.stockQuantity);
  const minimum = decimalToThousandths(row.minimumStock);
  return {
    id: row.id,
    name: row.name,
    unit: row.unit,
    stockQuantity: fromThousandths(stock),
    minimumStock: fromThousandths(minimum),
    stockStatus: stockStatus(stock, minimum),
    isArchived: row.isArchived,
    stockVersion: row.stockVersion.toString(),
  };
}

interface MovementRow {
  id: string;
  ingredientId: string;
  type: string;
  quantityDelta: DecimalLike;
  balanceAfter: DecimalLike;
  reason: string | null;
  orderId: string | null;
  createdAt: Date | string;
  ingredient: { name: string; unit: string };
  actor: { id: string; fullName: string };
}

function toMovementView(row: MovementRow): MovementView {
  return {
    id: row.id,
    ingredientId: row.ingredientId,
    ingredientName: row.ingredient.name,
    unit: row.ingredient.unit as IngredientUnit,
    type: row.type as MovementType,
    quantityDelta: signedText(row.quantityDelta),
    balanceAfter: fromThousandths(decimalToThousandths(row.balanceAfter)),
    reason: row.reason,
    orderId: row.orderId,
    actor: { id: row.actor.id, fullName: row.actor.fullName },
    createdAt: typeof row.createdAt === 'string' ? row.createdAt : row.createdAt.toISOString(),
  };
}

function badQuantity(error: unknown): never {
  if (error instanceof QuantityError) throw new BadRequestException(error.message);
  throw error;
}

function normalizeReason(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  try {
    return normalizeName(raw.normalize('NFC'), REASON_MAX).name;
  } catch (error: unknown) {
    if (error instanceof InvalidNameError) {
      throw new BadRequestException(`reason must be 1-${String(REASON_MAX)} characters without control characters`);
    }
    throw error;
  }
}

function isIdempotencyConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || (error as { code?: unknown }).code !== 'P2002') return false;
  const constraint = (
    error as { meta?: { driverAdapterError?: { cause?: { constraint?: { index?: unknown; fields?: unknown } } } } }
  ).meta?.driverAdapterError?.cause?.constraint;
  const fields = Array.isArray(constraint?.fields) ? (constraint.fields as unknown[]) : [];
  return (
    constraint?.index === IDEMPOTENCY_INDEX ||
    fields.includes('idempotency_key') ||
    fields.includes('"idempotency_key"')
  );
}

/** Validated, canonical request (before the ingredient row is locked). */
interface ValidatedAdjustment extends CanonicalAdjustment {
  amountThousandths: bigint | null;
  countedThousandths: bigint | null;
  expectedThousandths: bigint;
}

class Replay {
  constructor(readonly movementId: string) {}
}

/**
 * F08 Owner inventory adjustments (human-approved 2026-12-10, A2 Option 1).
 *
 * One READ COMMITTED interactive transaction per adjustment, following the ingredient row-locking and stock-version
 * protocols (backend/src/ingredients/ingredients.types.ts):
 *   1. SELECT ... FROM ingredients WHERE id = $1 FOR UPDATE (lock_timeout 3s);
 *   2. idempotency lookup FIRST: same key + same request_hash -> replay (no mutation); same key + different hash -> 409;
 *   3. archived -> 409; expectedStock / expectedStockVersion mismatch -> 409 (stale, incl. ABA);
 *   4. exact bigint arithmetic, PCS whole numbers, 0 <= new stock <= 10,000,000;
 *   5. UPDATE stock_quantity and stock_version = stock_version + 1, INSERT the movement with key + hash;
 *   6. F17: update the low-stock alert and its email event; COMMIT.
 * A unique violation on the idempotency index (a concurrent request with the same key on another ingredient) aborts the
 * transaction; the follow-up lookup runs in a fresh statement outside it.
 * Logging: action, type, ingredient id, actor id, request id only - never quantities, reasons or keys.
 */
@Injectable()
export class InventoryService {
  private readonly logger = new Logger('Inventory');

  constructor(private readonly prisma: PrismaService) {}

  async adjust(
    dto: CreateAdjustmentDto,
    rawKey: unknown,
    actor: AuthenticatedStaff,
    requestId?: string,
  ): Promise<AdjustmentResult> {
    const key = parseIdempotencyKey(rawKey);
    if (key === null) throw new BadRequestException(KEY_REQUIRED_MESSAGE);
    const request = this.validate(dto, actor);
    const hash = requestHash(request);

    let outcome: Replay | { movementId: string };
    try {
      outcome = await this.prisma.$transaction((tx) => this.adjustInTransaction(tx, request, key, hash), TX_OPTIONS);
    } catch (error: unknown) {
      if (!isIdempotencyConflict(error)) {
        if (isTransientDbError(error)) throw new ServiceUnavailableException(BUSY_MESSAGE);
        throw error;
      }
      // The failed transaction is gone; look the key up with a fresh statement.
      const existing = await this.prisma.inventoryMovement.findUnique({
        where: { idempotencyKey: key },
        select: { id: true, requestHash: true },
      });
      if (existing?.requestHash !== hash) throw new ConflictException(KEY_REUSED_MESSAGE);
      outcome = new Replay(existing.id);
    }

    const replayed = outcome instanceof Replay;
    const result = await this.result(outcome.movementId, replayed);
    this.logger.log(
      `${replayed ? 'inventory_adjustment_replayed' : 'inventory_adjusted'} type=${request.type} ingredient=${request.ingredientId} actor=${actor.id} [${requestId ?? '-'}]`,
    );
    return result;
  }

  async history(query: ListMovementsQuery): Promise<{
    movements: MovementView[];
    nextCursor: string | null;
    ingredient: StockSummary | null;
  }> {
    const limit = query.limit === undefined ? HISTORY_LIMIT_DEFAULT : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_LIMIT_MAX) {
      throw new BadRequestException('limit must be a whole number from 1 to 100');
    }
    const cursor = query.cursor === undefined ? null : decodeCursor(query.cursor);
    if (query.cursor !== undefined && cursor === null) throw new BadRequestException('cursor is invalid');
    const ingredientId = query.ingredientId?.toLowerCase() ?? null;

    let ingredient: StockSummary | null = null;
    if (ingredientId !== null) {
      const row = await this.prisma.ingredient.findUnique({ where: { id: ingredientId }, select: SUMMARY_SELECT });
      if (row === null) throw new NotFoundException(INGREDIENT_NOT_FOUND_MESSAGE);
      ingredient = toSummary(row);
    }

    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        ingredient_id: string;
        ingredient_name: string;
        unit: string;
        type: string;
        quantity_delta: string;
        balance_after: string;
        reason: string | null;
        order_id: string | null;
        actor_id: string;
        actor_name: string;
        created_at: string;
      }[]
    >`
      SELECT m.id::text AS id, m.ingredient_id::text AS ingredient_id, i.name AS ingredient_name, i.unit::text AS unit,
             m.type::text AS type, m.quantity_delta::text AS quantity_delta, m.balance_after::text AS balance_after,
             m.reason, m.order_id::text AS order_id, m.actor_id::text AS actor_id, u.full_name AS actor_name,
             to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
        FROM inventory_movements m
        JOIN ingredients i ON i.id = m.ingredient_id
        JOIN users u ON u.id = m.actor_id
       WHERE (${ingredientId}::uuid IS NULL OR m.ingredient_id = ${ingredientId}::uuid)
         AND (${query.type ?? null}::text IS NULL OR m.type::text = ${query.type ?? null}::text)
         AND (${cursor?.createdAt ?? null}::timestamptz IS NULL
              OR (m.created_at, m.id) < (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT ${limit + 1}`;

    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      movements: page.map((r) =>
        toMovementView({
          id: r.id,
          ingredientId: r.ingredient_id,
          type: r.type,
          quantityDelta: r.quantity_delta,
          balanceAfter: r.balance_after,
          reason: r.reason,
          orderId: r.order_id,
          createdAt: r.created_at,
          ingredient: { name: r.ingredient_name, unit: r.unit },
          actor: { id: r.actor_id, fullName: r.actor_name },
        }),
      ),
      nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null,
      ingredient,
    };
  }

  /** Per-type field rules and exact, unit-independent quantity validation (PCS is checked after locking). */
  private validate(dto: CreateAdjustmentDto, actor: AuthenticatedStaff): ValidatedAdjustment {
    const forbid = (field: 'quantity' | 'countedStock', present: boolean) => {
      if (present) throw new BadRequestException(`${field} is not allowed for ${dto.type}`);
    };
    const parse = (value: unknown, field: string) => {
      try {
        return parseQuantity(value, 'G', field);
      } catch (error: unknown) {
        return badQuantity(error);
      }
    };
    let amount: ReturnType<typeof parse> | null = null;
    let counted: ReturnType<typeof parse> | null = null;
    if (dto.type === 'ADJUSTMENT') {
      forbid('quantity', dto.quantity !== undefined);
      if (dto.countedStock === undefined) throw new BadRequestException('countedStock is required for ADJUSTMENT');
      counted = parse(dto.countedStock, 'countedStock');
    } else {
      forbid('countedStock', dto.countedStock !== undefined);
      if (dto.quantity === undefined) throw new BadRequestException(`quantity is required for ${dto.type}`);
      amount = parse(dto.quantity, 'quantity');
      if (amount.thousandths === 0n) throw new BadRequestException('quantity must be greater than zero');
    }
    const reason = normalizeReason(dto.reason);
    if (dto.type !== 'STOCK_IN' && reason === null) throw new BadRequestException(`reason is required for ${dto.type}`);
    const expected = parse(dto.expectedStock, 'expectedStock');
    const version = BigInt(dto.expectedStockVersion);
    if (version > MAX_VERSION) throw new BadRequestException('expectedStockVersion is out of range');
    return {
      actorId: actor.id,
      ingredientId: dto.ingredientId.toLowerCase(),
      type: dto.type,
      quantity: amount?.text ?? null,
      countedStock: counted?.text ?? null,
      expectedStock: expected.text,
      expectedStockVersion: version.toString(),
      reason,
      amountThousandths: amount?.thousandths ?? null,
      countedThousandths: counted?.thousandths ?? null,
      expectedThousandths: expected.thousandths,
    };
  }

  private async adjustInTransaction(
    tx: Tx,
    request: ValidatedAdjustment,
    key: string,
    hash: string,
  ): Promise<Replay | { movementId: string }> {
    await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
    const current = (
      await tx.$queryRaw<{ unit: IngredientUnit; stock: string; version: string; is_archived: boolean }[]>`
        SELECT unit::text AS unit, stock_quantity::text AS stock, stock_version::text AS version, is_archived
          FROM ingredients WHERE id = ${request.ingredientId}::uuid FOR UPDATE`
    )[0];
    if (current === undefined) throw new NotFoundException(INGREDIENT_NOT_FOUND_MESSAGE);

    // Replay detection comes before every stale/version/archive rejection.
    const existing = await tx.inventoryMovement.findUnique({
      where: { idempotencyKey: key },
      select: { id: true, requestHash: true },
    });
    if (existing !== null) {
      if (existing.requestHash !== hash) throw new ConflictException(KEY_REUSED_MESSAGE);
      return new Replay(existing.id);
    }

    if (current.is_archived) throw new ConflictException(ARCHIVED_MESSAGE);
    const stock = decimalToThousandths(current.stock);
    if (stock !== request.expectedThousandths || current.version !== request.expectedStockVersion) {
      throw new ConflictException(STALE_MESSAGE);
    }
    if (current.unit === 'PCS') {
      const whole = (v: bigint | null) => v === null || v % 1000n === 0n;
      if (!whole(request.amountThousandths) || !whole(request.countedThousandths)) {
        throw new BadRequestException('Quantities must be whole numbers for PCS.');
      }
    }

    let next: bigint;
    if (request.type === 'STOCK_IN') next = stock + (request.amountThousandths ?? 0n);
    else if (request.type === 'WASTE') {
      const amount = request.amountThousandths ?? 0n;
      if (amount > stock) throw new ConflictException(INSUFFICIENT_MESSAGE);
      next = stock - amount;
    } else {
      next = request.countedThousandths ?? 0n;
      if (next === stock) throw new BadRequestException(NO_CHANGE_MESSAGE);
    }
    if (next > QUANTITY_MAX_THOUSANDTHS) throw new ConflictException(LIMIT_MESSAGE);
    const delta = next - stock;

    await tx.ingredient.update({
      where: { id: request.ingredientId },
      data: { stockQuantity: fromThousandths(next), stockVersion: { increment: 1 } },
      select: { id: true },
    });
    const movement = await tx.inventoryMovement.create({
      data: {
        ingredientId: request.ingredientId,
        type: request.type,
        quantityDelta: `${delta < 0n ? '-' : ''}${fromThousandths(delta < 0n ? -delta : delta)}`,
        balanceAfter: fromThousandths(next),
        reason: request.reason,
        actorId: request.actorId,
        idempotencyKey: key,
        requestHash: hash,
      },
      select: { id: true },
    });
    await syncStockAlerts(tx, [request.ingredientId], 'STOCK');
    return { movementId: movement.id };
  }

  /** Rebuilt response: the stored movement plus the ingredient's CURRENT state (not a stored copy of a response). */
  private async result(movementId: string, replayed: boolean): Promise<AdjustmentResult> {
    const movement = await this.prisma.inventoryMovement.findUniqueOrThrow({
      where: { id: movementId },
      select: MOVEMENT_SELECT,
    });
    const ingredient = await this.prisma.ingredient.findUniqueOrThrow({
      where: { id: movement.ingredientId },
      select: SUMMARY_SELECT,
    });
    return { replayed, movement: toMovementView(movement), ingredient: toSummary(ingredient) };
  }
}
