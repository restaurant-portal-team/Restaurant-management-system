import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { InvalidNameError, normalizeName } from '../common/name-normalization.js';
import type { AppConfig } from '../config/env.validation.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CreateTableDto, RotateOrderingLinkDto, UpdateTableDto } from './dto/tables.dto.js';
import { buildOrderingUrl, generateOrderingToken } from './ordering-token.js';
import {
  BLOCKING_ORDER_WHERE,
  MAX_TABLES,
  TABLE_LABEL_MAX,
  TABLE_NUMBER_MAX,
  TABLE_VIEW_SELECT,
  type TableRow,
  type TableView,
  type TableWithLink,
  toTableView,
} from './tables.types.js';

type Tx = Prisma.TransactionClient;

export const TABLE_NOT_FOUND_MESSAGE = 'Table not found.';
export const DUPLICATE_NUMBER_MESSAGE = 'A table with this number already exists.';
export const TABLE_LIMIT_MESSAGE = `The restaurant can have at most ${MAX_TABLES} tables (including inactive tables).`;
export const STALE_LINK_MESSAGE = 'The ordering link was changed by another request. Refresh the tables and try again.';
export const BUSY_MESSAGE = 'Tables are being updated by another request. Please try again.';
export const EMPTY_UPDATE_MESSAGE = 'Provide at least one of number, label or isActive.';
export const LABEL_MESSAGE = `label must be 1-${TABLE_LABEL_MAX} characters without control characters, or null`;

/** Transaction-scoped advisory lock serialising table creation (two-int key space; see docs). */
export const CREATE_LOCK: readonly [number, number] = [20261202, 6];
const NUMBER_INDEX = 'restaurant_tables_number_key';
const TOKEN_INDEX = 'restaurant_tables_ordering_token_hash_key';
const TX_OPTIONS = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 } as const;
/** One retry, in a FRESH transaction, for a (practically impossible) token-hash collision. */
const MAX_ATTEMPTS = 2;

interface DriverCause {
  kind?: unknown;
  originalCode?: unknown;
  constraint?: { index?: unknown; fields?: unknown };
}

function driverCause(error: unknown): DriverCause | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const meta = (error as { meta?: { driverAdapterError?: { cause?: DriverCause } } }).meta;
  return meta?.driverAdapterError?.cause;
}

function prismaCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
}

/** Which unique index a P2002 violated: 'number', 'token' or 'other'. Never reads constraint DETAIL values. */
export function violatedUnique(error: unknown): 'number' | 'token' | 'other' | null {
  if (prismaCode(error) !== 'P2002') return null;
  const constraint = driverCause(error)?.constraint;
  const index = constraint?.index;
  const fields = Array.isArray(constraint?.fields) ? (constraint.fields as unknown[]) : [];
  const target = (error as { meta?: { target?: unknown } }).meta?.target;
  const targets = Array.isArray(target) ? (target as unknown[]) : [];
  if (
    index === NUMBER_INDEX ||
    fields.includes('"number"') ||
    fields.includes('number') ||
    targets.includes('number')
  ) {
    return 'number';
  }
  if (
    index === TOKEN_INDEX ||
    fields.includes('"ordering_token_hash"') ||
    fields.includes('ordering_token_hash') ||
    targets.includes('orderingTokenHash')
  ) {
    return 'token';
  }
  return 'other';
}

/** Lock timeout, transaction timeout, write conflict or deadlock: safe to retry later (503). */
export function isTransientDbError(error: unknown): boolean {
  const code = prismaCode(error);
  const sqlState = driverCause(error)?.originalCode;
  return code === 'P2028' || code === 'P2034' || sqlState === '55P03' || sqlState === '40001' || sqlState === '40P01';
}

/** Trim, collapse whitespace, reject control characters; null clears; undefined = unchanged. */
export function normalizeLabel(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined || raw === null) return raw;
  try {
    return normalizeName(raw, TABLE_LABEL_MAX).name;
  } catch (error: unknown) {
    if (error instanceof InvalidNameError) throw new BadRequestException(LABEL_MESSAGE);
    throw error;
  }
}

/**
 * F06 Owner tables management (human-approved 2026-12-02).
 *
 * Concurrency:
 * - Create: interactive READ COMMITTED transaction (one connection): SET LOCAL lock_timeout, transaction-scoped
 *   advisory lock CREATE_LOCK, count, insert. Concurrent creators are serialised, so the 200-table limit (an
 *   APPLICATION-level invariant, not a database constraint) cannot be exceeded through this service.
 * - Rotate: interactive transaction, row lock (SELECT ... FOR UPDATE), compare expectedIssuedAt (ms), new issuedAt
 *   strictly greater than the previous one, UPDATE guarded by the previous hash. Exactly one concurrent rotation
 *   can win; the others get 409. The link is returned only after commit.
 * - Number uniqueness is enforced by the unique index (P2002 -> 409), also under concurrency.
 *
 * Logging: action, actor id, table id, request id and table number. Never tokens, hashes or ordering URLs.
 */
@Injectable()
export class TablesService {
  private readonly logger = new Logger('Tables');
  private readonly publicWebOrigin: string;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<AppConfig, true>,
  ) {
    const origin = config.get('PUBLIC_WEB_ORIGIN', { infer: true });
    if (!origin) throw new Error('PUBLIC_WEB_ORIGIN must be configured.');
    this.publicWebOrigin = origin;
  }

  /** All tables (ordered by number) with derived occupancy, read in ONE consistent snapshot. */
  async list(): Promise<TableView[]> {
    const [rows, open] = await this.prisma.$transaction(
      [
        this.prisma.restaurantTable.findMany({
          select: TABLE_VIEW_SELECT,
          orderBy: { number: 'asc' },
          take: TABLE_NUMBER_MAX,
        }),
        this.prisma.order.groupBy({
          by: ['tableId'],
          where: BLOCKING_ORDER_WHERE,
          _count: { _all: true },
        }),
      ],
      { isolationLevel: 'RepeatableRead' },
    );
    const counts = new Map(open.map((group) => [group.tableId, group._count._all]));
    return rows.map((row) => toTableView(row, counts.get(row.id) ?? 0));
  }

  async create(dto: CreateTableDto, actor: AuthenticatedStaff, requestId?: string): Promise<TableWithLink> {
    const label = normalizeLabel(dto.label) ?? null;
    for (let attempt = 1; ; attempt += 1) {
      const { token, tokenHash } = generateOrderingToken();
      const issuedAt = new Date();
      try {
        const row = await this.prisma.$transaction(async (tx) => {
          await this.lockForCreate(tx);
          const total = await tx.restaurantTable.count();
          if (total >= MAX_TABLES) throw new ConflictException(TABLE_LIMIT_MESSAGE);
          return tx.restaurantTable.create({
            data: { number: dto.number, label, orderingTokenHash: tokenHash, orderingTokenRotatedAt: issuedAt },
            select: TABLE_VIEW_SELECT,
          });
        }, TX_OPTIONS);
        this.audit('table_created', actor, row.id, requestId, `number=${row.number}`);
        return {
          table: toTableView(row, 0),
          orderingLink: { url: buildOrderingUrl(this.publicWebOrigin, token), issuedAt: issuedAt.toISOString() },
        };
      } catch (error: unknown) {
        if (this.shouldRetryCollision(error, attempt)) continue;
        throw this.mapWriteError(error);
      }
    }
  }

  async update(id: string, dto: UpdateTableDto, actor: AuthenticatedStaff, requestId?: string): Promise<TableView> {
    if (dto.number === undefined && dto.label === undefined && dto.isActive === undefined) {
      throw new BadRequestException(EMPTY_UPDATE_MESSAGE);
    }
    const label = normalizeLabel(dto.label);
    const before = await this.prisma.restaurantTable.findUnique({ where: { id }, select: TABLE_VIEW_SELECT });
    if (before === null) throw new NotFoundException(TABLE_NOT_FOUND_MESSAGE);

    const data: Prisma.RestaurantTableUpdateInput = {};
    const changed: string[] = [];
    if (dto.number !== undefined && dto.number !== before.number) {
      data.number = dto.number;
      changed.push('number');
    }
    if (label !== undefined && label !== before.label) {
      data.label = label;
      changed.push('label');
    }
    const activeChanged = dto.isActive !== undefined && dto.isActive !== before.isActive;
    if (activeChanged) data.isActive = dto.isActive;

    let row: TableRow = before;
    if (changed.length > 0 || activeChanged) {
      try {
        row = await this.prisma.restaurantTable.update({ where: { id }, data, select: TABLE_VIEW_SELECT });
      } catch (error: unknown) {
        if (prismaCode(error) === 'P2025') throw new NotFoundException(TABLE_NOT_FOUND_MESSAGE);
        throw this.mapWriteError(error);
      }
      if (changed.length > 0) this.audit('table_updated', actor, id, requestId, `fields=${changed.join(',')}`);
      if (activeChanged) this.audit(row.isActive ? 'table_activated' : 'table_deactivated', actor, id, requestId);
    }
    return toTableView(row, await this.openOrderCount(this.prisma, id));
  }

  async rotateOrderingLink(
    id: string,
    dto: RotateOrderingLinkDto,
    actor: AuthenticatedStaff,
    requestId?: string,
  ): Promise<TableWithLink> {
    const expectedMs = dto.expectedIssuedAt === null ? null : new Date(dto.expectedIssuedAt).getTime();
    if (expectedMs !== null && Number.isNaN(expectedMs)) {
      throw new BadRequestException('expectedIssuedAt must be an ISO 8601 timestamp or null');
    }
    for (let attempt = 1; ; attempt += 1) {
      const { token, tokenHash } = generateOrderingToken();
      try {
        const result = await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
          const current = (
            await tx.$queryRaw<{ hash: string | null; issued_at: Date | null }[]>`
              SELECT ordering_token_hash AS hash, ordering_token_rotated_at AS issued_at
                FROM restaurant_tables WHERE id = ${id}::uuid FOR UPDATE`
          )[0];
          if (current === undefined) throw new NotFoundException(TABLE_NOT_FOUND_MESSAGE);
          const currentMs = current.issued_at === null ? null : new Date(current.issued_at).getTime();
          // Stale, replayed or concurrent rotation: the Owner did not see the link that is current now.
          if (currentMs !== expectedMs) throw new ConflictException(STALE_LINK_MESSAGE);
          // Strictly increasing, so an old expectedIssuedAt can never match a newer link (ms precision).
          const issuedAt = new Date(Math.max(Date.now(), (currentMs ?? 0) + 1));
          const updated = await tx.restaurantTable.updateMany({
            where: { id, orderingTokenHash: current.hash },
            data: { orderingTokenHash: tokenHash, orderingTokenRotatedAt: issuedAt },
          });
          if (updated.count !== 1) throw new ConflictException(STALE_LINK_MESSAGE);
          const row = await tx.restaurantTable.findUnique({ where: { id }, select: TABLE_VIEW_SELECT });
          if (row === null) throw new NotFoundException(TABLE_NOT_FOUND_MESSAGE);
          return { row, issuedAt, open: await this.openOrderCount(tx, id) };
        }, TX_OPTIONS);
        this.audit('table_link_rotated', actor, id, requestId);
        return {
          table: toTableView(result.row, result.open),
          orderingLink: {
            url: buildOrderingUrl(this.publicWebOrigin, token),
            issuedAt: result.issuedAt.toISOString(),
          },
        };
      } catch (error: unknown) {
        if (this.shouldRetryCollision(error, attempt)) continue;
        throw this.mapWriteError(error);
      }
    }
  }

  private async lockForCreate(tx: Tx): Promise<void> {
    await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CREATE_LOCK[0]}::int4, ${CREATE_LOCK[1]}::int4)`;
  }

  private openOrderCount(db: Tx, tableId: string): Promise<number> {
    return db.order.count({ where: { tableId, ...BLOCKING_ORDER_WHERE } });
  }

  /** A token-hash collision aborts the transaction; the caller retries ONCE in a new transaction. */
  private shouldRetryCollision(error: unknown, attempt: number): boolean {
    if (violatedUnique(error) !== 'token' || attempt >= MAX_ATTEMPTS) return false;
    this.logger.warn('ordering_token_collision_retry');
    return true;
  }

  private mapWriteError(error: unknown): unknown {
    switch (violatedUnique(error)) {
      case 'number':
        return new ConflictException(DUPLICATE_NUMBER_MESSAGE);
      case null:
        break;
      default:
        // Unexpected or repeated unique violation: generic 500 (no constraint details are exposed or logged).
        return new Error('Unexpected unique constraint violation on restaurant_tables');
    }
    if (isTransientDbError(error)) return new ServiceUnavailableException(BUSY_MESSAGE);
    return error;
  }

  private audit(action: string, actor: AuthenticatedStaff, targetId: string, requestId?: string, detail = ''): void {
    this.logger.log(
      `${action} actor=${actor.id} target=${targetId}${detail ? ` ${detail}` : ''} [${requestId ?? '-'}]`,
    );
  }
}
