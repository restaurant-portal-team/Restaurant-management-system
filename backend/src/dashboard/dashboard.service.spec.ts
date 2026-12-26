import { BadRequestException, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../config/env.validation.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { businessDayOf, formatPlainDate } from './business-time.js';
import { PERIOD_MESSAGES } from './dashboard-periods.js';
import { DASHBOARD_BUSY_MESSAGE, DashboardService, SNAPSHOT_ERROR, SNAPSHOT_OPTIONS } from './dashboard.service.js';

const NOW = new Date('2026-12-25T10:00:00.000Z');

interface Statement {
  sql: string;
  values: unknown[];
}

type Rows = Record<string, unknown>[];

const DEFAULT_ROWS: Record<string, Rows> = {
  settings: [{ isolation: 'repeatable read', read_only: 'on' }],
  operational: [{ pending: '2', preparing: '1', ready: '3', served_unpaid: '4' }],
  stock: [{ low_stock: '5', out_of_stock: '2', unread: '1' }],
  financial: [
    {
      cur_sales: '1000.00',
      cur_discounts: '50.00',
      cur_paid: '3',
      prev_sales: '800.00',
      prev_discounts: '0',
      prev_paid: '2',
    },
  ],
  orders: [{ cur_orders: '6', cur_cancelled: '0', prev_orders: '0', prev_cancelled: '0' }],
  // Business dates as PostgreSQL returns them ((paid_at AT TIME ZONE zone)::date, grouped and ordered); 2026-12-25 is
  // summed from two rows to prove exact cent accumulation.
  chart: [
    { day: '2026-12-20', sales: '120.50' },
    { day: '2026-12-21', sales: '0.25' },
    { day: '2026-12-25', sales: '600.00' },
    { day: '2026-12-25', sales: '400.00' },
  ],
  dishes: [
    { name: 'Chicken Karahi', quantity: '7', gross: '8400.00' },
    { name: 'Daal', quantity: '7', gross: '2100.00' },
  ],
};

function kindOf(sql: string): string {
  if (sql === 'SET TRANSACTION READ ONLY') return 'set';
  if (sql.includes('transaction_isolation')) return 'settings';
  if (sql.includes('served_unpaid')) return 'operational';
  if (sql.includes('FROM ingredients')) return 'stock';
  if (sql.includes('cur_sales')) return 'financial';
  if (sql.includes('cur_orders')) return 'orders';
  if (sql.includes('AS day')) return 'chart';
  if (sql.includes('FROM order_items')) return 'dishes';
  throw new Error(`unexpected SQL: ${sql}`);
}

const RECENT = {
  id: '0190a000-0000-7000-8000-000000000101',
  orderNumber: 376,
  status: 'SERVED',
  paymentStatus: 'PAID',
  subtotal: '1250.00',
  createdAt: new Date('2026-12-25T08:00:00.000Z'),
  table: { number: 4, label: 'Window' },
  items: [{ quantity: 2 }, { quantity: 1 }],
};

function setup(overrides: Partial<Record<string, Rows>> = {}, timeZone = 'Asia/Karachi') {
  const statements: Statement[] = [];
  const transactions: unknown[] = [];
  const findMany = vi.fn(() => Promise.resolve([RECENT]));
  const record =
    (returns: (sql: string, values: unknown[]) => unknown) =>
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      statements.push({ sql, values });
      return Promise.resolve(returns(sql, values));
    };
  const tx = {
    $executeRaw: record(() => 0),
    $queryRaw: record((sql, values) => {
      const rows = overrides[kindOf(sql)] ?? DEFAULT_ROWS[kindOf(sql)];
      // Like the SQL WHERE clause: default chart rows outside the bound window are not returned (overrides are raw).
      if (kindOf(sql) !== 'chart' || 'chart' in overrides) return rows;
      const [zone, start, end] = values as [string, Date, Date];
      const from = formatPlainDate(businessDayOf(start, zone));
      const last = formatPlainDate(businessDayOf(new Date(end.getTime() - 1), zone)); // end is exclusive
      return (rows as { day: string }[]).filter((r) => r.day >= from && r.day <= last);
    }),
    order: { findMany },
  };
  const prisma = {
    $transaction: vi.fn((fn: (client: typeof tx) => Promise<unknown>, options: unknown) => {
      transactions.push(options);
      return fn(tx);
    }),
  };
  const config = { get: () => timeZone } as unknown as ConfigService<AppConfig, true>;
  const service = new DashboardService(prisma as unknown as PrismaService, config);
  return { service, statements, transactions, findMany, prisma };
}

describe('DashboardService (F18)', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  it('reads everything inside one read-only REPEATABLE READ snapshot and verifies it first', async () => {
    const { service, statements, transactions } = setup();
    await service.owner({}, 'req-1', NOW);
    expect(transactions).toEqual([SNAPSHOT_OPTIONS]);
    expect(SNAPSHOT_OPTIONS.isolationLevel).toBe('RepeatableRead');
    expect(statements[0]?.sql).toBe('SET TRANSACTION READ ONLY');
    expect(statements[1]?.sql).toContain("current_setting('transaction_isolation')");
    expect(statements).toHaveLength(8);
  });

  it('refuses to report when the snapshot is not read-only repeatable read (fails closed)', async () => {
    for (const settings of [
      [{ isolation: 'read committed', read_only: 'on' }],
      [{ isolation: 'repeatable read', read_only: 'off' }],
      [],
    ]) {
      const { service, statements } = setup({ settings });
      await expect(service.owner({}, undefined, NOW)).rejects.toThrow(SNAPSHOT_ERROR);
      expect(statements).toHaveLength(2);
    }
  });

  it('never writes: only SELECT statements after SET TRANSACTION READ ONLY, every value bound as a parameter', async () => {
    const { service, statements } = setup();
    await service.owner({ period: 'custom', from: '2026-12-01', to: '2026-12-20' }, undefined, NOW);
    for (const { sql } of statements.slice(1)) {
      expect(sql.trim()).toMatch(/^SELECT /);
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|FOR UPDATE|FOR SHARE|LOCK)\b/i);
      expect(sql).not.toContain('2026-12');
      expect(sql).not.toContain('Asia/Karachi');
    }
  });

  it('maps exact totals, average over paid orders only, comparisons and the zero-filled chart', async () => {
    const { service } = setup();
    const result = await service.owner({}, undefined, NOW);
    expect(result.financial).toEqual({
      paidSales: { current: '1000.00', previous: '800.00', changePercent: '25.0' },
      discounts: { current: '50.00', previous: '0.00', changePercent: null },
      paidOrders: { current: 3, previous: 2, changePercent: '50.0' },
      // 1000.00 / 3 paid orders = 333.33 (not 1000.00 / 6 total orders).
      averagePaidOrderValue: { current: '333.33', previous: '400.00', changePercent: '-16.7' },
      totalOrders: { current: 6, previous: 0, changePercent: null },
      cancelledOrders: { current: 0, previous: 0, changePercent: null },
    });
    expect(result.salesChart).toMatchObject({ kind: 'SEVEN_DAY_TREND', from: '2026-12-19', to: '2026-12-25' });
    expect(result.salesChart.days).toEqual([
      { date: '2026-12-19', paidSales: '0.00' },
      { date: '2026-12-20', paidSales: '120.50' },
      { date: '2026-12-21', paidSales: '0.25' },
      { date: '2026-12-22', paidSales: '0.00' },
      { date: '2026-12-23', paidSales: '0.00' },
      { date: '2026-12-24', paidSales: '0.00' },
      { date: '2026-12-25', paidSales: '1000.00' },
    ]);
    expect(result.topDishes).toEqual([
      { rank: 1, name: 'Chicken Karahi', quantity: 7, grossSales: '8400.00' },
      { rank: 2, name: 'Daal', quantity: 7, grossSales: '2100.00' },
    ]);
  });

  it('reports an unavailable average and comparisons when there are no paid orders', async () => {
    const zero = { cur_sales: '0', cur_discounts: '0', cur_paid: '0', prev_sales: '0', prev_discounts: '0', prev_paid: '0' };
    const { service } = setup({ financial: [zero], chart: [], dishes: [] });
    const result = await service.owner({ period: 'yesterday' }, undefined, NOW);
    expect(result.financial.paidSales).toEqual({ current: '0.00', previous: '0.00', changePercent: null });
    expect(result.financial.averagePaidOrderValue).toEqual({ current: null, previous: null, changePercent: null });
    expect(result.salesChart.days).toEqual([{ date: '2026-12-24', paidSales: '0.00' }]);
    expect(result.topDishes).toEqual([]);
  });

  it('keeps operational counts independent of the period: same SQL, no period parameters', async () => {
    const a = setup();
    const b = setup();
    const today = await a.service.owner({}, undefined, NOW);
    const custom = await b.service.owner({ period: 'previousMonth' }, undefined, NOW);
    expect(today.operational).toEqual(custom.operational);
    expect(today.operational).toEqual({
      pendingOrders: 2,
      preparingOrders: 1,
      readyOrders: 3,
      servedUnpaidOrders: 4,
      lowStockIngredients: 5,
      outOfStockIngredients: 2,
      unreadStockAlerts: 1,
    });
    for (const s of [...a.statements, ...b.statements]) {
      if (s.sql.includes('served_unpaid') || s.sql.includes('FROM ingredients')) expect(s.values).toEqual([]);
    }
  });

  it('counts low stock from the ingredient rows (F17 rules), separately from unread alerts', async () => {
    const { service, statements } = setup({ stock: [{ low_stock: '3', out_of_stock: '1', unread: '0' }] });
    const result = await service.owner({}, undefined, NOW);
    // All alerts read: the low-stock counts stay, only the unread count is zero.
    expect(result.operational).toMatchObject({ lowStockIngredients: 3, outOfStockIngredients: 1, unreadStockAlerts: 0 });
    const sql = statements.find((s) => s.sql.includes('FROM ingredients'))?.sql ?? '';
    expect(sql).toContain('NOT i.is_archived');
    expect(sql).toContain('i.stock_quantity = 0');
    expect(sql).toContain('i.stock_quantity > 0 AND i.stock_quantity < i.minimum_stock');
    expect(sql).toContain('a.open_key = i.id');
  });

  it('uses the paid cohort by payment time for sales, discounts, chart and dishes', async () => {
    const { service, statements } = setup();
    await service.owner({ period: 'yesterday' }, undefined, NOW);
    const start = new Date('2026-12-23T19:00:00.000Z');
    const end = new Date('2026-12-24T19:00:00.000Z');
    for (const kind of ['financial', 'chart', 'dishes']) {
      const s = statements.find((x) => kindOf(x.sql) === kind);
      expect(s?.sql).toContain("o.payment_status = 'PAID' AND o.status <> 'CANCELLED'");
      expect(s?.sql).toContain('pay.paid_at >=');
      expect(s?.values).toEqual(expect.arrayContaining([start, end]));
    }
    const financial = statements.find((x) => kindOf(x.sql) === 'financial')?.sql ?? '';
    expect(financial).toContain('COUNT(DISTINCT pay.order_id)');
    const dishes = statements.find((x) => kindOf(x.sql) === 'dishes');
    expect(dishes?.sql).toContain('GROUP BY oi.menu_item_id');
    expect(dishes?.sql).toContain('oi.unit_price_snapshot * oi.quantity');
    expect(dishes?.sql).toContain('ORDER BY SUM(oi.quantity) DESC');
    expect(dishes?.values.at(-1)).toBe(5);
    const orders = statements.find((x) => kindOf(x.sql) === 'orders')?.sql ?? '';
    expect(orders).toContain("status <> 'CANCELLED' AND created_at >=");
    expect(orders).toContain("status = 'CANCELLED' AND cancelled_at >=");
  });

  it('groups the chart by business date in SQL with the configured zone as a bound parameter', async () => {
    const karachi = setup();
    await karachi.service.owner({}, undefined, NOW);
    const sql = karachi.statements.find((s) => kindOf(s.sql) === 'chart');
    expect(sql?.sql).toContain('(pay.paid_at AT TIME ZONE ?::text)::date');
    expect(sql?.sql).not.toMatch(/now\(\)|current_|Asia\/Karachi/i);
    // Period to date: inclusive Karachi midnight start, exclusive end at the request instant.
    expect(sql?.values).toEqual(['Asia/Karachi', new Date('2026-12-18T19:00:00.000Z'), NOW]);
    const utc = setup({}, 'UTC');
    expect((await utc.service.owner({}, undefined, NOW)).timezone).toBe('UTC');
    expect(utc.statements.find((s) => kindOf(s.sql) === 'chart')?.values).toEqual([
      'UTC',
      new Date('2026-12-19T00:00:00Z'),
      NOW,
    ]);
    // New York across the 8 March 2026 DST start: window bounds come from the zone rules, dates map one to one.
    const ny = setup({ chart: [{ day: '2026-03-08', sales: '1.00' }, { day: '2026-03-09', sales: '2.00' }] }, 'America/New_York');
    const result = await ny.service.owner({ period: 'custom', from: '2026-03-07', to: '2026-03-09' }, undefined, NOW);
    expect(ny.statements.find((s) => kindOf(s.sql) === 'chart')?.values).toEqual([
      'America/New_York',
      new Date('2026-03-07T05:00:00Z'),
      new Date('2026-03-10T04:00:00Z'),
    ]);
    expect(result.salesChart.days).toEqual([
      { date: '2026-03-07', paidSales: '0.00' },
      { date: '2026-03-08', paidSales: '1.00' },
      { date: '2026-03-09', paidSales: '2.00' },
    ]);
  });

  it('refuses a chart date outside the requested window instead of dropping or shifting it', async () => {
    const { service } = setup({ chart: [{ day: '2026-12-26', sales: '1.00' }] });
    await expect(service.owner({}, undefined, NOW)).rejects.toThrow('Unexpected aggregate value');
  });

  it('returns only allowlisted fields: no tokens, emails, staff, recipes or item details', async () => {
    const { service, findMany } = setup();
    const result = await service.owner({}, undefined, NOW);
    expect(Object.keys(result).sort()).toEqual(
      ['financial', 'generatedAt', 'operational', 'period', 'recentOrders', 'salesChart', 'timezone', 'topDishes'].sort(),
    );
    expect(result.recentOrders).toEqual([
      {
        id: RECENT.id,
        orderNumber: 376,
        status: 'SERVED',
        paymentStatus: 'PAID',
        table: { number: 4, label: 'Window' },
        itemCount: 3,
        subtotal: '1250.00',
        createdAt: '2026-12-25T08:00:00.000Z',
      },
    ]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 5, orderBy: { orderNumber: 'desc' } }));
    const json = JSON.stringify(result);
    for (const secret of ['tracking', 'Token', 'email', 'password', 'recipe', 'menuItemId', 'recordedBy']) {
      expect(json).not.toContain(secret);
    }
  });

  it('turns period errors into 400 before touching the database', async () => {
    const { service, prisma } = setup();
    await expect(service.owner({ period: 'custom', from: '2026-12-10', to: '2026-12-01' }, undefined, NOW)).rejects.toEqual(
      new BadRequestException(PERIOD_MESSAGES.reversed),
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('answers 503 for a busy database and rethrows other errors', async () => {
    const busy = setup();
    busy.prisma.$transaction.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'P2028' }));
    await expect(busy.service.owner({}, 'req-9', NOW)).rejects.toEqual(
      new ServiceUnavailableException(DASHBOARD_BUSY_MESSAGE),
    );
    const broken = setup();
    broken.prisma.$transaction.mockRejectedValueOnce(new Error('boom'));
    await expect(broken.service.owner({}, undefined, NOW)).rejects.toThrow('boom');
  });

  it('refuses malformed aggregates instead of guessing', async () => {
    const { service } = setup({ chart: [{ day: '2026-12-25', sales: '1.005' }] });
    await expect(service.owner({}, undefined, NOW)).rejects.toThrow('Unexpected aggregate value');
  });
});
