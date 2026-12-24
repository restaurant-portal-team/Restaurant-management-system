import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../config/env.validation.js';
import type { Prisma } from '../generated/prisma/client.js';
import { OWNER_ORDER_SELECT, toOwnerOrderView } from '../orders/order-views.types.js';
import { formatCents } from '../menu/money.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isTransientDbError } from '../tables/tables.service.js';
import {
  averageCents,
  averageMetric,
  countMetric,
  moneyMetric,
  sqlCount,
  sqlMoneyToCents,
} from './dashboard-math.js';
import { businessDayOf, formatPlainDate } from './business-time.js';
import { PeriodError, type ResolvedPeriod, type ReportWindow, resolvePeriod } from './dashboard-periods.js';
import { type OwnerDashboard, RECENT_ORDERS_LIMIT, TOP_DISHES_LIMIT } from './dashboard.types.js';
import type { OwnerDashboardQuery } from './dto/dashboard-query.dto.js';

export const DASHBOARD_BUSY_MESSAGE = 'The dashboard is busy. Please try again in a moment.';
export const SNAPSHOT_ERROR = 'Dashboard snapshot is not a read-only repeatable-read transaction';

/** One short read-only snapshot: every section below sees the same committed data. */
export const SNAPSHOT_OPTIONS = { isolationLevel: 'RepeatableRead', maxWait: 3_000, timeout: 8_000 } as const;

type Tx = Prisma.TransactionClient;

interface SettingsRow {
  isolation: string;
  read_only: string;
}
interface OperationalRow {
  pending: string;
  preparing: string;
  ready: string;
  served_unpaid: string;
}
interface StockRow {
  low_stock: string;
  out_of_stock: string;
  unread: string;
}
interface FinancialRow {
  cur_sales: string;
  cur_discounts: string;
  cur_paid: string;
  prev_sales: string;
  prev_discounts: string;
  prev_paid: string;
}
interface OrderCountRow {
  cur_orders: string;
  cur_cancelled: string;
  prev_orders: string;
  prev_cancelled: string;
}
interface ChartRow {
  /** Whole hours since the chart start. */
  hour: string;
  sales: string;
}
interface DishRow {
  name: string;
  quantity: string;
  gross: string;
}

const view = (window: ReportWindow) => ({
  from: window.from,
  to: window.to,
  start: window.start.toISOString(),
  end: window.end.toISOString(),
});

/**
 * F18 Owner dashboard (human-approved 2026-12-25). Read-only: it never writes orders, payments, stock, alerts or outbox
 * events. Aggregation happens in PostgreSQL with bound parameters (no string-built SQL) and bounded results.
 *
 * Paid cohort: orders with payment_status PAID, not CANCELLED, whose single F16 payment (payments.order_id is unique: no
 * partial payments, refunds or corrections exist) was recorded inside the window. Payment and order join one-to-one, so
 * sums cannot be multiplied; top dishes join the items of exactly those orders.
 */
@Injectable()
export class DashboardService {
  private readonly logger = new Logger('Dashboard');
  private readonly timeZone: string;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.timeZone = config.get('BUSINESS_TIMEZONE', { infer: true });
  }

  async owner(query: OwnerDashboardQuery, requestId?: string, now: Date = new Date()): Promise<OwnerDashboard> {
    let period: ResolvedPeriod;
    try {
      period = resolvePeriod(query, now, this.timeZone);
    } catch (error: unknown) {
      if (error instanceof PeriodError) throw new BadRequestException(error.message);
      throw error;
    }
    try {
      return await this.prisma.$transaction((tx) => this.snapshot(tx, period, now), SNAPSHOT_OPTIONS);
    } catch (error: unknown) {
      if (isTransientDbError(error)) {
        this.logger.warn(`dashboard_busy requestId=${requestId ?? '-'}`);
        throw new ServiceUnavailableException(DASHBOARD_BUSY_MESSAGE);
      }
      throw error;
    }
  }

  private async snapshot(tx: Tx, period: ResolvedPeriod, now: Date): Promise<OwnerDashboard> {
    // Must run before the first query of the transaction; then prove the snapshot guarantees instead of assuming them.
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const [settings] = await tx.$queryRaw<SettingsRow[]>`
      SELECT current_setting('transaction_isolation') AS isolation,
             current_setting('transaction_read_only') AS read_only`;
    if (settings?.isolation !== 'repeatable read' || settings.read_only !== 'on') throw new Error(SNAPSHOT_ERROR);

    const operational = await this.operational(tx);
    const stock = await this.stock(tx);
    const financial = await this.financial(tx, period);
    const orders = await this.orderCounts(tx, period);
    const chart = await this.chart(tx, period);
    const dishes = await this.topDishes(tx, period.current);
    const recent = await tx.order.findMany({
      select: OWNER_ORDER_SELECT,
      orderBy: { orderNumber: 'desc' },
      take: RECENT_ORDERS_LIMIT,
    });

    const curSales = sqlMoneyToCents(financial.cur_sales);
    const prevSales = sqlMoneyToCents(financial.prev_sales);
    const curPaid = sqlCount(financial.cur_paid);
    const prevPaid = sqlCount(financial.prev_paid);
    const byDay = this.chartDays(period, chart);

    return {
      generatedAt: now.toISOString(),
      timezone: this.timeZone,
      operational: {
        pendingOrders: sqlCount(operational.pending),
        preparingOrders: sqlCount(operational.preparing),
        readyOrders: sqlCount(operational.ready),
        servedUnpaidOrders: sqlCount(operational.served_unpaid),
        lowStockIngredients: sqlCount(stock.low_stock),
        outOfStockIngredients: sqlCount(stock.out_of_stock),
        unreadStockAlerts: sqlCount(stock.unread),
      },
      period: {
        key: period.key,
        ...view(period.current),
        complete: period.current.complete,
        comparison: { ...view(period.previous), basis: period.comparisonBasis },
      },
      financial: {
        paidSales: moneyMetric(curSales, prevSales),
        discounts: moneyMetric(sqlMoneyToCents(financial.cur_discounts), sqlMoneyToCents(financial.prev_discounts)),
        paidOrders: countMetric(curPaid, prevPaid),
        averagePaidOrderValue: averageMetric(averageCents(curSales, curPaid), averageCents(prevSales, prevPaid)),
        totalOrders: countMetric(sqlCount(orders.cur_orders), sqlCount(orders.prev_orders)),
        cancelledOrders: countMetric(sqlCount(orders.cur_cancelled), sqlCount(orders.prev_cancelled)),
      },
      salesChart: {
        kind: period.chart.kind,
        ...view(period.chart),
        days: period.chart.days.map((date) => ({ date, paidSales: formatCents(byDay.get(date) ?? 0n) })),
      },
      topDishes: dishes.map((row, index) => ({
        rank: index + 1,
        name: row.name,
        quantity: sqlCount(row.quantity),
        grossSales: formatCents(sqlMoneyToCents(row.gross)),
      })),
      recentOrders: recent.map(toOwnerOrderView),
    };
  }

  private async operational(tx: Tx): Promise<OperationalRow> {
    const [row] = await tx.$queryRaw<OperationalRow[]>`
      SELECT COUNT(*) FILTER (WHERE status = 'PENDING')::text AS pending,
             COUNT(*) FILTER (WHERE status = 'PREPARING')::text AS preparing,
             COUNT(*) FILTER (WHERE status = 'READY')::text AS ready,
             COUNT(*) FILTER (WHERE status = 'SERVED' AND payment_status = 'UNPAID')::text AS served_unpaid
        FROM orders
       WHERE status IN ('PENDING', 'PREPARING', 'READY') OR (status = 'SERVED' AND payment_status = 'UNPAID')`;
    if (row === undefined) throw new Error('Missing operational counts');
    return row;
  }

  /** F17 rules: stock 0 = OUT_OF_STOCK; 0 < stock < minimum = LOW_STOCK; archived ingredients never count. */
  private async stock(tx: Tx): Promise<StockRow> {
    const [row] = await tx.$queryRaw<StockRow[]>`
      SELECT COUNT(*) FILTER (WHERE i.stock_quantity > 0 AND i.stock_quantity < i.minimum_stock)::text AS low_stock,
             COUNT(*) FILTER (WHERE i.stock_quantity = 0)::text AS out_of_stock,
             COUNT(a.id) FILTER (WHERE a.read_at IS NULL)::text AS unread
        FROM ingredients i
        LEFT JOIN stock_alerts a ON a.open_key = i.id
       WHERE NOT i.is_archived AND (i.stock_quantity = 0 OR i.stock_quantity < i.minimum_stock)`;
    if (row === undefined) throw new Error('Missing stock counts');
    return row;
  }

  private async financial(tx: Tx, { current: c, previous: p }: ResolvedPeriod): Promise<FinancialRow> {
    const [row] = await tx.$queryRaw<FinancialRow[]>`
      SELECT COALESCE(SUM(pay.total_amount) FILTER (WHERE pay.paid_at >= ${c.start} AND pay.paid_at < ${c.end}), 0)::text
               AS cur_sales,
             COALESCE(SUM(pay.discount_amount) FILTER (WHERE pay.paid_at >= ${c.start} AND pay.paid_at < ${c.end}), 0)::text
               AS cur_discounts,
             COUNT(DISTINCT pay.order_id) FILTER (WHERE pay.paid_at >= ${c.start} AND pay.paid_at < ${c.end})::text
               AS cur_paid,
             COALESCE(SUM(pay.total_amount) FILTER (WHERE pay.paid_at >= ${p.start} AND pay.paid_at < ${p.end}), 0)::text
               AS prev_sales,
             COALESCE(SUM(pay.discount_amount) FILTER (WHERE pay.paid_at >= ${p.start} AND pay.paid_at < ${p.end}), 0)::text
               AS prev_discounts,
             COUNT(DISTINCT pay.order_id) FILTER (WHERE pay.paid_at >= ${p.start} AND pay.paid_at < ${p.end})::text
               AS prev_paid
        FROM payments pay
        JOIN orders o ON o.id = pay.order_id
       WHERE o.payment_status = 'PAID' AND o.status <> 'CANCELLED'
         AND pay.paid_at >= ${p.start} AND pay.paid_at < ${c.end}`;
    if (row === undefined) throw new Error('Missing financial totals');
    return row;
  }

  /** Total = not cancelled now, by creation time; cancelled = by cancellation time. */
  private async orderCounts(tx: Tx, { current: c, previous: p }: ResolvedPeriod): Promise<OrderCountRow> {
    const [row] = await tx.$queryRaw<OrderCountRow[]>`
      SELECT COUNT(*) FILTER (WHERE status <> 'CANCELLED' AND created_at >= ${c.start} AND created_at < ${c.end})::text
               AS cur_orders,
             COUNT(*) FILTER (WHERE status = 'CANCELLED' AND cancelled_at >= ${c.start} AND cancelled_at < ${c.end})::text
               AS cur_cancelled,
             COUNT(*) FILTER (WHERE status <> 'CANCELLED' AND created_at >= ${p.start} AND created_at < ${p.end})::text
               AS prev_orders,
             COUNT(*) FILTER (WHERE status = 'CANCELLED' AND cancelled_at >= ${p.start} AND cancelled_at < ${p.end})::text
               AS prev_cancelled
        FROM orders
       WHERE (created_at >= ${p.start} AND created_at < ${c.end})
          OR (cancelled_at >= ${p.start} AND cancelled_at < ${c.end})`;
    if (row === undefined) throw new Error('Missing order counts');
    return row;
  }

  /**
   * Paid sales per whole hour since the chart start (at most 92 x 24 + 1 rows). The hour is the difference between two
   * values that reach PostgreSQL the same way (the column and a bound parameter), so it is independent of the database
   * session time zone; the business day of each hour is then decided here, in BUSINESS_TIMEZONE. (Gate 2 finding: the
   * Prisma driver adapter sends instants without an offset, so "paid_at AT TIME ZONE" grouping in SQL would be shifted
   * by the session zone offset.)
   */
  private chart(tx: Tx, { chart }: ResolvedPeriod): Promise<ChartRow[]> {
    return tx.$queryRaw<ChartRow[]>`
      SELECT floor(extract(epoch FROM (pay.paid_at - ${chart.start}::timestamptz)) / 3600)::bigint::text AS hour,
             SUM(pay.total_amount)::text AS sales
        FROM payments pay
        JOIN orders o ON o.id = pay.order_id
       WHERE o.payment_status = 'PAID' AND o.status <> 'CANCELLED'
         AND pay.paid_at >= ${chart.start} AND pay.paid_at < ${chart.end}
       GROUP BY 1`;
  }

  /** Sums the hourly rows into business days; days without sales stay absent (filled with 0 by the caller). */
  private chartDays({ chart }: ResolvedPeriod, rows: ChartRow[]): Map<string, bigint> {
    const byDay = new Map<string, bigint>();
    for (const row of rows) {
      const instant = new Date(chart.start.getTime() + sqlCount(row.hour) * 3_600_000);
      const day = formatPlainDate(businessDayOf(instant, this.timeZone));
      byDay.set(day, (byDay.get(day) ?? 0n) + sqlMoneyToCents(row.sales));
    }
    return byDay;
  }

  /**
   * Grouped by the stable menu item id (a renamed dish stays one row; two dishes with the same name stay apart) and shown
   * with its latest name snapshot. Ties: higher gross sales, then the older dish (UUIDv7 ids are time-ordered).
   */
  private topDishes(tx: Tx, window: ReportWindow): Promise<DishRow[]> {
    return tx.$queryRaw<DishRow[]>`
      SELECT (array_agg(oi.name_snapshot ORDER BY o.created_at DESC, oi.id DESC))[1] AS name,
             SUM(oi.quantity)::text AS quantity,
             SUM(oi.unit_price_snapshot * oi.quantity)::text AS gross
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
        JOIN payments pay ON pay.order_id = o.id
       WHERE o.payment_status = 'PAID' AND o.status <> 'CANCELLED'
         AND pay.paid_at >= ${window.start} AND pay.paid_at < ${window.end}
       GROUP BY oi.menu_item_id
       ORDER BY SUM(oi.quantity) DESC, SUM(oi.unit_price_snapshot * oi.quantity) DESC, oi.menu_item_id ASC
       LIMIT ${TOP_DISHES_LIMIT}`;
  }
}
