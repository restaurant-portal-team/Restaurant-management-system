import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../config/env.validation.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isTransientDbError } from '../tables/tables.service.js';
import { businessDayOf, formatPlainDate, startOfBusinessDay } from './business-time.js';
import { DASHBOARD_BUSY_MESSAGE, SNAPSHOT_ERROR, SNAPSHOT_OPTIONS } from './dashboard.service.js';
import { KITCHEN_RECENT_LIMIT, type KitchenDashboard, type KitchenRecentOrder } from './dashboard.types.js';

export const KITCHEN_QUERY_MESSAGE = 'This endpoint does not accept query parameters.';
export const KITCHEN_ROW_ERROR = 'Unexpected kitchen dashboard row';

type Tx = Prisma.TransactionClient;

interface SettingsRow {
  isolation: string;
  read_only: string;
}
interface CountRow {
  pending: string;
  preparing: string;
  ready: string;
  ready_today: string;
}
interface RecentRow {
  id: string;
  order_number: number;
  status: string;
  table_number: number;
  table_label: string | null;
  since: Date | null;
  item_count: string;
}

const COUNT = /^\d{1,9}$/;
const toCount = (text: string | undefined): number => {
  if (text === undefined || !COUNT.test(text)) throw new Error(KITCHEN_ROW_ERROR);
  return Number(text);
};

/**
 * Fail closed: reject any query parameter (including repeated, empty-named or array forms) before touching the
 * database. Both the parsed query and the raw query string are checked, so parser quirks cannot hide a parameter.
 */
export function assertNoQuery(query: unknown, url: string): void {
  const mark = url.indexOf('?');
  const raw = mark === -1 ? '' : url.slice(mark + 1);
  const parsed = query !== null && query !== undefined && (typeof query !== 'object' || Object.keys(query).length > 0);
  if (parsed || raw.length > 0) throw new BadRequestException(KITCHEN_QUERY_MESSAGE);
}

/**
 * F19 Kitchen dashboard (human-approved 2026-12-25). Read-only: one REPEATABLE READ READ ONLY snapshot, two bounded
 * queries with bound parameters, no writes. Business day: the BUSINESS_TIMEZONE calendar date of `now` (F18
 * business-time utilities); readyToday counts ready_at in [start, end) whatever the current status (served included).
 * All instants are UTC (SM-TIME-01 sessions); no manual offsets.
 */
@Injectable()
export class KitchenDashboardService {
  private readonly logger = new Logger('KitchenDashboard');
  private readonly timeZone: string;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.timeZone = config.get('BUSINESS_TIMEZONE', { infer: true });
  }

  async kitchen(requestId?: string, clock: () => Date = () => new Date()): Promise<KitchenDashboard> {
    try {
      return await this.prisma.$transaction((tx) => this.snapshot(tx, clock), SNAPSHOT_OPTIONS);
    } catch (error: unknown) {
      if (isTransientDbError(error)) {
        this.logger.warn(`kitchen_dashboard_busy requestId=${requestId ?? '-'}`);
        throw new ServiceUnavailableException(DASHBOARD_BUSY_MESSAGE);
      }
      throw error;
    }
  }

  private async snapshot(tx: Tx, clock: () => Date): Promise<KitchenDashboard> {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const [settings] = await tx.$queryRaw<SettingsRow[]>`
      SELECT current_setting('transaction_isolation') AS isolation,
             current_setting('transaction_read_only') AS read_only`;
    if (settings?.isolation !== 'repeatable read' || settings.read_only !== 'on') throw new Error(SNAPSHOT_ERROR);

    // One instant for generatedAt and the business-day window, taken once the snapshot is established.
    const now = clock();
    const day = businessDayOf(now, this.timeZone);
    const start = startOfBusinessDay(day, this.timeZone);
    const end = startOfBusinessDay(day + 1, this.timeZone);

    const [counts] = await tx.$queryRaw<CountRow[]>`
      SELECT COUNT(*) FILTER (WHERE status = 'PENDING')::text AS pending,
             COUNT(*) FILTER (WHERE status = 'PREPARING')::text AS preparing,
             COUNT(*) FILTER (WHERE status = 'READY')::text AS ready,
             COUNT(*) FILTER (WHERE ready_at >= ${start} AND ready_at < ${end})::text AS ready_today
        FROM orders
       WHERE status IN ('PENDING', 'PREPARING', 'READY') OR (ready_at >= ${start} AND ready_at < ${end})`;
    if (counts === undefined) throw new Error(KITCHEN_ROW_ERROR);

    // Limit first, then sum the quantities of at most KITCHEN_RECENT_LIMIT orders (no N+1, no full-table aggregate).
    const rows = await tx.$queryRaw<RecentRow[]>`
      WITH recent AS (
        SELECT o.id, o.order_number, o.status::text AS status, o.table_id,
               CASE WHEN o.status = 'PENDING' THEN o.created_at ELSE o.accepted_at END AS since
          FROM orders o
         WHERE o.status IN ('PENDING', 'PREPARING')
         ORDER BY since ASC, o.id ASC
         LIMIT ${KITCHEN_RECENT_LIMIT}
      )
      SELECT r.id::text AS id, r.order_number, r.status, t.number AS table_number, t.label AS table_label, r.since,
             COALESCE((SELECT SUM(i.quantity) FROM order_items i WHERE i.order_id = r.id), 0)::text AS item_count
        FROM recent r
        JOIN restaurant_tables t ON t.id = r.table_id
       ORDER BY r.since ASC, r.id ASC`;

    return {
      generatedAt: now.toISOString(),
      businessDate: formatPlainDate(day),
      timeZone: this.timeZone,
      counts: {
        pending: toCount(counts.pending),
        preparing: toCount(counts.preparing),
        ready: toCount(counts.ready),
        readyToday: toCount(counts.ready_today),
      },
      recent: rows.map(toRecent),
    };
  }
}

function toRecent(row: RecentRow): KitchenRecentOrder {
  if ((row.status !== 'PENDING' && row.status !== 'PREPARING') || !(row.since instanceof Date)) {
    throw new Error(KITCHEN_ROW_ERROR);
  }
  return {
    id: row.id,
    orderNumber: row.order_number,
    status: row.status,
    table: { number: row.table_number, label: row.table_label },
    since: row.since.toISOString(),
    itemCount: toCount(row.item_count),
  };
}
