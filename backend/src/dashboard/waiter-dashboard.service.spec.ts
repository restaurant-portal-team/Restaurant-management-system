import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../config/env.validation.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { DASHBOARD_BUSY_MESSAGE, SNAPSHOT_ERROR, SNAPSHOT_OPTIONS } from './dashboard.service.js';
import { WAITER_READY_LIMIT_DASHBOARD } from './dashboard.types.js';
import { WAITER_ROW_ERROR, WaiterDashboardService } from './waiter-dashboard.service.js';

type Status = 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';
interface Fixture {
  n: number;
  table: string;
  status: Status;
  readyAt?: Date;
  servedBy?: string;
  servedAt?: Date;
  quantities?: number[];
}
interface Statement {
  sql: string;
  values: unknown[];
}

const id = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const at = (iso: string) => new Date(iso);
const ME = '0190a000-0000-7000-8000-00000000aaaa';
const OTHER = '0190a000-0000-7000-8000-00000000bbbb';
const NOW = at('2026-12-25T10:00:00.000Z'); // Karachi business day 2026-12-25 = [2026-12-24T19:00Z, 2026-12-25T19:00Z)
const ACTIVE: readonly Status[] = ['PENDING', 'PREPARING', 'READY'];

/** In-memory stand-in applying the same WHERE / FILTER / ORDER BY / LIMIT rules to fixtures (bound values only). */
function setup(fixtures: Fixture[], options: { timeZone?: string; settings?: Record<string, string>; counts?: unknown } = {}) {
  const statements: Statement[] = [];
  const transactions: unknown[] = [];
  const record =
    (returns: (sql: string, values: unknown[]) => unknown) =>
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      statements.push({ sql, values });
      return Promise.resolve(returns(sql, values));
    };
  const query = (sql: string, values: unknown[]): unknown => {
    if (sql.includes('transaction_isolation')) return [options.settings ?? { isolation: 'repeatable read', read_only: 'on' }];
    if (sql.includes('active_tables')) {
      if (options.counts !== undefined) return options.counts;
      const [waiter, start, end] = values as [string, Date, Date];
      const active = fixtures.filter((f) => ACTIVE.includes(f.status));
      const n = (s: Status) => String(fixtures.filter((f) => f.status === s).length);
      const mine = fixtures.filter(
        (f) => f.servedBy === waiter && f.servedAt !== undefined && f.servedAt >= start && f.servedAt < end,
      );
      return [
        {
          active_tables: String(new Set(active.map((f) => f.table)).size),
          active_orders: String(active.length),
          pending: n('PENDING'),
          preparing: n('PREPARING'),
          ready: n('READY'),
          served_by_you: String(mine.length),
        },
      ];
    }
    if (sql.includes('WITH ready')) {
      const [limit] = values as [number];
      return fixtures
        .filter((f) => f.status === 'READY')
        .sort((a, b) => (a.readyAt?.getTime() ?? 0) - (b.readyAt?.getTime() ?? 0) || (id(a.n) < id(b.n) ? -1 : 1))
        .slice(0, limit)
        .map((f) => ({
          id: id(f.n),
          order_number: f.n,
          table_number: Number(f.table),
          table_label: f.table === '1' ? 'Window' : null,
          ready_at: f.readyAt ?? null,
          item_count: String((f.quantities ?? [1]).reduce((s, q) => s + q, 0)),
        }));
    }
    throw new Error(`unexpected SQL: ${sql}`);
  };
  const tx = { $executeRaw: record(() => 0), $queryRaw: record(query) };
  const prisma = {
    $transaction: vi.fn((fn: (client: typeof tx) => Promise<unknown>, opts: unknown) => {
      transactions.push(opts);
      return fn(tx);
    }),
  };
  const config = { get: () => options.timeZone ?? 'Asia/Karachi' } as unknown as ConfigService<AppConfig, true>;
  return { service: new WaiterDashboardService(prisma as unknown as PrismaService, config), statements, transactions, prisma };
}

describe('WaiterDashboardService (F20)', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  it('reads inside one verified read-only REPEATABLE READ snapshot with two bounded queries and no writes', async () => {
    const { service, statements, transactions } = setup([]);
    await service.waiter(ME, 'r', () => NOW);
    expect(transactions).toEqual([SNAPSHOT_OPTIONS]);
    expect(statements[0]?.sql).toBe('SET TRANSACTION READ ONLY');
    expect(statements).toHaveLength(4);
    expect(statements[3]?.values).toEqual([WAITER_READY_LIMIT_DASHBOARD]);
    expect(WAITER_READY_LIMIT_DASHBOARD).toBe(8);
    for (const s of statements) expect(s.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|FOR UPDATE)\b/i);
  });

  it('fails closed on a wrong snapshot, maps transient errors to 503 and rethrows others', async () => {
    const wrong = setup([], { settings: { isolation: 'repeatable read', read_only: 'off' } });
    await expect(wrong.service.waiter(ME, undefined, () => NOW)).rejects.toThrow(SNAPSHOT_ERROR);
    expect(wrong.statements).toHaveLength(2);
    const busy = setup([]);
    busy.prisma.$transaction.mockRejectedValueOnce(Object.assign(new Error('t'), { code: 'P2028' }));
    await expect(busy.service.waiter(ME, 'r', () => NOW)).rejects.toEqual(new ServiceUnavailableException(DASHBOARD_BUSY_MESSAGE));
    const broken = setup([]);
    broken.prisma.$transaction.mockRejectedValueOnce(new Error('boom'));
    await expect(broken.service.waiter(ME, 'r', () => NOW)).rejects.toThrow('boom');
  });

  it('counts distinct active tables, active orders = pending + preparing + ready, and only my served orders today', async () => {
    const { service, statements } = setup([
      { n: 1, table: '1', status: 'PENDING' },
      { n: 2, table: '1', status: 'PREPARING' }, // same table: one active table
      { n: 3, table: '1', status: 'READY', readyAt: at('2026-12-25T09:00:00Z') },
      { n: 4, table: '2', status: 'READY', readyAt: at('2026-12-25T09:30:00Z') },
      { n: 5, table: '3', status: 'SERVED', servedBy: ME, servedAt: at('2026-12-24T19:00:00.000Z') }, // start, included
      { n: 6, table: '3', status: 'SERVED', servedBy: ME, servedAt: at('2026-12-24T18:59:59.999Z') }, // previous day
      { n: 7, table: '3', status: 'SERVED', servedBy: OTHER, servedAt: at('2026-12-25T08:00:00Z') }, // other waiter
      { n: 8, table: '3', status: 'SERVED', servedBy: ME, servedAt: at('2026-12-25T18:59:59.999Z') }, // last ms
      { n: 9, table: '4', status: 'CANCELLED' },
    ]);
    const result = await service.waiter(ME, undefined, () => NOW);
    expect(result.counts).toEqual({ activeTables: 2, activeOrders: 4, pending: 1, preparing: 1, ready: 2, servedByYouToday: 2 });
    expect(result.businessDate).toBe('2026-12-25');
    expect(result.generatedAt).toBe(NOW.toISOString());
    // The waiter id is bound (never interpolated) together with the exact business-day window.
    const values = statements[2]?.values ?? [];
    expect(values[0]).toBe(ME);
    expect((values[1] as Date).toISOString()).toBe('2026-12-24T19:00:00.000Z');
    expect((values[2] as Date).toISOString()).toBe('2026-12-25T19:00:00.000Z');
    expect(statements[2]?.sql).not.toContain(ME);
  });

  it('isolates waiters: the same data gives each waiter only their own served count', async () => {
    const data: Fixture[] = [
      { n: 1, table: '3', status: 'SERVED', servedBy: ME, servedAt: at('2026-12-25T08:00:00Z') },
      { n: 2, table: '3', status: 'SERVED', servedBy: OTHER, servedAt: at('2026-12-25T08:00:00Z') },
      { n: 3, table: '3', status: 'SERVED', servedBy: OTHER, servedAt: at('2026-12-25T09:00:00Z') },
    ];
    expect((await setup(data).service.waiter(ME, undefined, () => NOW)).counts.servedByYouToday).toBe(1);
    expect((await setup(data).service.waiter(OTHER, undefined, () => NOW)).counts.servedByYouToday).toBe(2);
  });

  it.each([
    ['Asia/Karachi', '2026-12-24T19:00:00.000Z'],
    ['UTC', '2026-12-25T00:00:00.000Z'],
    ['Asia/Kolkata', '2026-12-24T18:30:00.000Z'],
    ['America/New_York', '2026-12-25T05:00:00.000Z'],
  ])('uses the %s business day for servedByYouToday', async (zone, start) => {
    const { service, statements } = setup([], { timeZone: zone });
    await service.waiter(ME, undefined, () => at('2026-12-25T12:00:00.000Z'));
    const [, s, e] = statements[2]?.values as [string, Date, Date];
    expect(s.toISOString()).toBe(start);
    expect(e.getTime() - s.getTime()).toBe(86_400_000);
  });

  it('switches the business day exactly at Karachi midnight', async () => {
    const data: Fixture[] = [{ n: 1, table: '3', status: 'SERVED', servedBy: ME, servedAt: at('2026-12-25T18:59:59.999Z') }];
    const before = await setup(data).service.waiter(ME, undefined, () => at('2026-12-25T18:59:59.999Z'));
    const after = await setup(data).service.waiter(ME, undefined, () => at('2026-12-25T19:00:00.000Z'));
    expect([before.businessDate, before.counts.servedByYouToday]).toEqual(['2026-12-25', 1]);
    expect([after.businessDate, after.counts.servedByYouToday]).toEqual(['2026-12-26', 0]);
  });

  it('lists READY orders only, oldest ready_at first, id tie-break, at most 8, quantities summed, allowlisted', async () => {
    const t = at('2026-12-25T09:00:00.000Z');
    const fixtures: Fixture[] = [
      { n: 12, table: '2', status: 'READY', readyAt: t, quantities: [1] },
      { n: 11, table: '1', status: 'READY', readyAt: t, quantities: [2, 3] },
      { n: 10, table: '2', status: 'PREPARING' },
      ...Array.from({ length: 8 }, (_, i): Fixture => ({ n: 20 + i, table: '2', status: 'READY', readyAt: at(`2026-12-25T09:1${String(i)}:00Z`) })),
    ];
    const { ready } = await setup(fixtures).service.waiter(ME, undefined, () => NOW);
    expect(ready.map((r) => r.orderNumber)).toEqual([11, 12, 20, 21, 22, 23, 24, 25]);
    expect(ready[0]).toEqual({ id: id(11), orderNumber: 11, table: { number: 1, label: 'Window' }, readyAt: t.toISOString(), itemCount: 5 });
    for (const r of ready) expect(Object.keys(r).sort()).toEqual(['id', 'itemCount', 'orderNumber', 'readyAt', 'table']);
  });

  it('returns zeros and an empty list for an empty operational state; output carries no sensitive fields', async () => {
    const result = await setup([]).service.waiter(ME, undefined, () => NOW);
    expect(result.counts).toEqual({ activeTables: 0, activeOrders: 0, pending: 0, preparing: 0, ready: 0, servedByYouToday: 0 });
    expect(result.ready).toEqual([]);
    expect(Object.keys(result).sort()).toEqual(['businessDate', 'counts', 'generatedAt', 'ready', 'timeZone']);
    expect(JSON.stringify(result)).not.toMatch(/subtotal|total|payment|token|hash|price|ById|email/i);
  });

  it('fails closed when active orders do not equal pending + preparing + ready, or rows are malformed', async () => {
    const inconsistent = setup([], {
      counts: [{ active_tables: '1', active_orders: '5', pending: '1', preparing: '1', ready: '1', served_by_you: '0' }],
    });
    await expect(inconsistent.service.waiter(ME, undefined, () => NOW)).rejects.toThrow(WAITER_ROW_ERROR);
    const malformed = setup([], {
      counts: [{ active_tables: 'x', active_orders: '0', pending: '0', preparing: '0', ready: '0', served_by_you: '0' }],
    });
    await expect(malformed.service.waiter(ME, undefined, () => NOW)).rejects.toThrow(WAITER_ROW_ERROR);
  });
});
