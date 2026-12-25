import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../config/env.validation.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isTransientDbError } from '../tables/tables.service.js';
import { businessDayOf, formatPlainDate, startOfBusinessDay } from './business-time.js';
import { DASHBOARD_BUSY_MESSAGE, SNAPSHOT_ERROR, SNAPSHOT_OPTIONS } from './dashboard.service.js';
import { WAITER_READY_LIMIT_DASHBOARD, type WaiterDashboard, type WaiterReadyOrder } from './dashboard.types.js';

export const WAITER_ROW_ERROR = 'Unexpected waiter dashboard row';

type Tx = Prisma.TransactionClient;

interface SettingsRow {
  isolation: string;
  read_only: string;
}
interface CountRow {
  active_tables: string;
  active_orders: string;
  pending: string;
  preparing: string;
  ready: string;
  served_by_you: string;
}
interface ReadyRow {
  id: string;
  order_number: number;
  table_number: number;
  table_label: string | null;
  ready_at: Date | null;
  item_count: string;
}

const COUNT = /^\d{1,9}$/;
const toCount = (text: string | undefined): number => {
  if (text === undefined || !COUNT.test(text)) throw new Error(WAITER_ROW_ERROR);
  return Number(text);
};

/**
 * F20 Waiter dashboard (human-approved 2026-12-25, D1-D6). Read-only: one REPEATABLE READ READ ONLY snapshot verified
 * before the first query, two bounded parameterized queries, no writes. The waiter id comes from the session only.
 * Business day: BUSINESS_TIMEZONE calendar date of the snapshot instant (F18 utilities); UTC sessions (SM-TIME-01).
 */
@Injectable()
export class WaiterDashboardService {
  private readonly logger = new Logger('WaiterDashboard');
  private readonly timeZone: string;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.timeZone = config.get('BUSINESS_TIMEZONE', { infer: true });
  }

  async waiter(waiterId: string, requestId?: string, clock: () => Date = () => new Date()): Promise<WaiterDashboard> {
    try {
      return await this.prisma.$transaction((tx) => this.snapshot(tx, waiterId, clock), SNAPSHOT_OPTIONS);
    } catch (error: unknown) {
      if (isTransientDbError(error)) {
        this.logger.warn(`waiter_dashboard_busy requestId=${requestId ?? '-'}`);
        throw new ServiceUnavailableException(DASHBOARD_BUSY_MESSAGE);
      }
      throw error;
    }
  }

  private async snapshot(tx: Tx, waiterId: string, clock: () => Date): Promise<WaiterDashboard> {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const [settings] = await tx.$queryRaw<SettingsRow[]>`
      SELECT current_setting('transaction_isolation') AS isolation,
             current_setting('transaction_read_only') AS read_only`;
    if (settings?.isolation !== 'repeatable read' || settings.read_only !== 'on') throw new Error(SNAPSHOT_ERROR);

    const now = clock();
    const day = businessDayOf(now, this.timeZone);
    const start = startOfBusinessDay(day, this.timeZone);
    const end = startOfBusinessDay(day + 1, this.timeZone);

    const [counts] = await tx.$queryRaw<CountRow[]>`
      SELECT COUNT(DISTINCT table_id) FILTER (WHERE status IN ('PENDING', 'PREPARING', 'READY'))::text AS active_tables,
             COUNT(*) FILTER (WHERE status IN ('PENDING', 'PREPARING', 'READY'))::text AS active_orders,
             COUNT(*) FILTER (WHERE status = 'PENDING')::text AS pending,
             COUNT(*) FILTER (WHERE status = 'PREPARING')::text AS preparing,
             COUNT(*) FILTER (WHERE status = 'READY')::text AS ready,
             COUNT(*) FILTER (WHERE served_by_id = ${waiterId}::uuid AND served_at >= ${start} AND served_at < ${end})::text
               AS served_by_you
        FROM orders
       WHERE status IN ('PENDING', 'PREPARING', 'READY')
          OR (served_by_id = ${waiterId}::uuid AND served_at >= ${start} AND served_at < ${end})`;
    if (counts === undefined) throw new Error(WAITER_ROW_ERROR);

    const rows = await tx.$queryRaw<ReadyRow[]>`
      WITH ready AS (
        SELECT o.id, o.order_number, o.table_id, o.ready_at
          FROM orders o
         WHERE o.status = 'READY'
         ORDER BY o.ready_at ASC, o.id ASC
         LIMIT ${WAITER_READY_LIMIT_DASHBOARD}
      )
      SELECT r.id::text AS id, r.order_number, t.number AS table_number, t.label AS table_label, r.ready_at,
             COALESCE((SELECT SUM(i.quantity) FROM order_items i WHERE i.order_id = r.id), 0)::text AS item_count
        FROM ready r
        JOIN restaurant_tables t ON t.id = r.table_id
       ORDER BY r.ready_at ASC, r.id ASC`;

    const pending = toCount(counts.pending);
    const preparing = toCount(counts.preparing);
    const ready = toCount(counts.ready);
    const activeOrders = toCount(counts.active_orders);
    // Same snapshot, same rows: anything else means the query is wrong, so fail closed rather than show it.
    if (activeOrders !== pending + preparing + ready) throw new Error(WAITER_ROW_ERROR);

    return {
      generatedAt: now.toISOString(),
      businessDate: formatPlainDate(day),
      timeZone: this.timeZone,
      counts: {
        activeTables: toCount(counts.active_tables),
        activeOrders,
        pending,
        preparing,
        ready,
        servedByYouToday: toCount(counts.served_by_you),
      },
      ready: rows.map(toReady),
    };
  }
}

function toReady(row: ReadyRow): WaiterReadyOrder {
  if (!(row.ready_at instanceof Date)) throw new Error(WAITER_ROW_ERROR);
  return {
    id: row.id,
    orderNumber: row.order_number,
    table: { number: row.table_number, label: row.table_label },
    readyAt: row.ready_at.toISOString(),
    itemCount: toCount(row.item_count),
  };
}
