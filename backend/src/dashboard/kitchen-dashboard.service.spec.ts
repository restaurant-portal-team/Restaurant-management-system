import { BadRequestException, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../config/env.validation.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { DASHBOARD_BUSY_MESSAGE, SNAPSHOT_ERROR, SNAPSHOT_OPTIONS } from './dashboard.service.js';
import { KITCHEN_RECENT_LIMIT } from './dashboard.types.js';
import {
  assertNoQuery,
  KITCHEN_QUERY_MESSAGE,
  KITCHEN_ROW_ERROR,
  KitchenDashboardService,
} from './kitchen-dashboard.service.js';

type Status = 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';
interface Fixture {
  id: string;
  number: number;
  status: Status;
  createdAt: Date;
  acceptedAt?: Date;
  readyAt?: Date;
  quantities: number[];
}
interface Statement {
  sql: string;
  values: unknown[];
}

const id = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const at = (iso: string) => new Date(iso);
const TABLE = { table_number: 4, table_label: 'Window' };

/** In-memory PostgreSQL stand-in that applies the same WHERE / ORDER BY / LIMIT rules to fixtures (bound values). */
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
    if (sql.includes('ready_today')) {
      if (options.counts !== undefined) return options.counts;
      const [start, end] = values as [Date, Date];
      const today = (f: Fixture) => f.readyAt !== undefined && f.readyAt >= start && f.readyAt < end;
      const n = (p: (f: Fixture) => boolean) => String(fixtures.filter(p).length);
      return [
        {
          pending: n((f) => f.status === 'PENDING'),
          preparing: n((f) => f.status === 'PREPARING'),
          ready: n((f) => f.status === 'READY'),
          ready_today: n(today),
        },
      ];
    }
    if (sql.includes('WITH recent')) {
      const [limit] = values as [number];
      const since = (f: Fixture) => (f.status === 'PENDING' ? f.createdAt : (f.acceptedAt ?? null));
      return fixtures
        .filter((f) => f.status === 'PENDING' || f.status === 'PREPARING')
        .sort((a, b) => (since(a)?.getTime() ?? 0) - (since(b)?.getTime() ?? 0) || (id(a.number) < id(b.number) ? -1 : 1))
        .slice(0, limit)
        .map((f) => ({
          id: id(f.number),
          order_number: f.number,
          status: f.status,
          ...TABLE,
          since: since(f),
          item_count: String(f.quantities.reduce((s, q) => s + q, 0)),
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
  const service = new KitchenDashboardService(prisma as unknown as PrismaService, config);
  return { service, statements, transactions, prisma };
}

const NOW = at('2026-12-25T10:00:00.000Z'); // 15:00 in Karachi, business date 2026-12-25
const clock = (d: Date) => () => d;

describe('KitchenDashboardService (F19)', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  it('reads inside one verified read-only REPEATABLE READ snapshot with exactly two bounded queries', async () => {
    const { service, statements, transactions } = setup([]);
    await service.kitchen('req-1', clock(NOW));
    expect(transactions).toEqual([SNAPSHOT_OPTIONS]);
    expect(statements[0]?.sql).toBe('SET TRANSACTION READ ONLY');
    expect(statements[1]?.sql).toContain("current_setting('transaction_isolation')");
    expect(statements).toHaveLength(4);
    expect(statements[3]?.values).toEqual([KITCHEN_RECENT_LIMIT]);
    expect(KITCHEN_RECENT_LIMIT).toBe(8);
    for (const s of statements) expect(s.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|FOR UPDATE)\b/i);
  });

  it('fails closed when the snapshot is not read-only repeatable read', async () => {
    const { service, statements } = setup([], { settings: { isolation: 'read committed', read_only: 'on' } });
    await expect(service.kitchen(undefined, clock(NOW))).rejects.toThrow(SNAPSHOT_ERROR);
    expect(statements).toHaveLength(2);
  });

  it('maps transient database errors to 503 and rethrows others', async () => {
    const busy = setup([]);
    busy.prisma.$transaction.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'P2028' }));
    await expect(busy.service.kitchen('r', clock(NOW))).rejects.toEqual(new ServiceUnavailableException(DASHBOARD_BUSY_MESSAGE));
    const broken = setup([]);
    broken.prisma.$transaction.mockRejectedValueOnce(new Error('boom'));
    await expect(broken.service.kitchen('r', clock(NOW))).rejects.toThrow('boom');
  });

  it('counts current statuses and today readiness by ready_at, including orders served since', async () => {
    const { service } = setup([
      { id: '', number: 1, status: 'PENDING', createdAt: at('2026-12-25T09:00:00Z'), quantities: [1] },
      { id: '', number: 2, status: 'PENDING', createdAt: at('2026-12-24T09:00:00Z'), quantities: [1] },
      { id: '', number: 3, status: 'PREPARING', createdAt: at('2026-12-25T08:00:00Z'), acceptedAt: at('2026-12-25T08:05:00Z'), quantities: [2] },
      { id: '', number: 4, status: 'READY', createdAt: at('2026-12-25T07:00:00Z'), readyAt: at('2026-12-25T07:30:00Z'), quantities: [1] },
      { id: '', number: 5, status: 'SERVED', createdAt: at('2026-12-24T18:00:00Z'), readyAt: at('2026-12-24T19:00:00Z'), quantities: [1] },
      { id: '', number: 6, status: 'SERVED', createdAt: at('2026-12-24T17:00:00Z'), readyAt: at('2026-12-24T18:59:59.999Z'), quantities: [1] },
      { id: '', number: 7, status: 'CANCELLED', createdAt: at('2026-12-25T06:00:00Z'), quantities: [1] },
    ]);
    const result = await service.kitchen(undefined, clock(NOW));
    // Karachi day 2026-12-25 = [2026-12-24T19:00:00Z, 2026-12-25T19:00:00Z): #4 and #5 (served) count, #6 (1 ms before) does not.
    expect(result.counts).toEqual({ pending: 2, preparing: 1, ready: 1, readyToday: 2 });
    expect(result.businessDate).toBe('2026-12-25');
    expect(result.timeZone).toBe('Asia/Karachi');
    expect(result.generatedAt).toBe(NOW.toISOString());
  });

  it.each([
    ['Asia/Karachi', '2026-12-24T19:00:00.000Z', '2026-12-24T18:59:59.999Z', '2026-12-25'],
    ['UTC', '2026-12-25T00:00:00.000Z', '2026-12-24T23:59:59.999Z', '2026-12-25'],
    ['Asia/Kolkata', '2026-12-24T18:30:00.000Z', '2026-12-24T18:29:59.999Z', '2026-12-25'],
    ['Asia/Kathmandu', '2026-12-24T18:15:00.000Z', '2026-12-24T18:14:59.999Z', '2026-12-25'],
    ['America/New_York', '2026-12-25T05:00:00.000Z', '2026-12-25T04:59:59.999Z', '2026-12-25'],
  ])('binds the inclusive start and exclusive end of the %s business day (same instant as generatedAt)', async (zone, start, before, date) => {
    const { service, statements } = setup(
      [
        { id: '', number: 1, status: 'SERVED', createdAt: at(before), readyAt: at(start), quantities: [1] },
        { id: '', number: 2, status: 'SERVED', createdAt: at(before), readyAt: at(before), quantities: [1] },
      ],
      { timeZone: zone },
    );
    const result = await service.kitchen(undefined, clock(at('2026-12-25T12:00:00.000Z')));
    const values = (statements[2]?.values ?? []) as [Date, Date, Date, Date];
    expect(values[0].toISOString()).toBe(start);
    expect(values[1].getTime() - values[0].getTime()).toBe(86_400_000);
    expect(values[2]).toEqual(values[0]);
    expect(values[3]).toEqual(values[1]);
    expect(result.counts.readyToday).toBe(1);
    expect(result.businessDate).toBe(date);
  });

  it('uses the business day of the snapshot instant around Karachi midnight', async () => {
    const fixtures: Fixture[] = [
      { id: '', number: 1, status: 'SERVED', createdAt: at('2026-12-25T18:00:00Z'), readyAt: at('2026-12-25T18:59:59.999Z'), quantities: [1] },
      { id: '', number: 2, status: 'SERVED', createdAt: at('2026-12-25T18:00:00Z'), readyAt: at('2026-12-25T19:00:00Z'), quantities: [1] },
    ];
    const before = await setup(fixtures).service.kitchen(undefined, clock(at('2026-12-25T18:59:59.999Z')));
    const after = await setup(fixtures).service.kitchen(undefined, clock(at('2026-12-25T19:00:00.000Z')));
    expect([before.businessDate, before.counts.readyToday]).toEqual(['2026-12-25', 1]);
    expect([after.businessDate, after.counts.readyToday]).toEqual(['2026-12-26', 1]);
  });

  it('lists PENDING and PREPARING only, oldest status timestamp first, id tie-break, at most 8, quantities summed', async () => {
    const t = '2026-12-25T09:00:00.000Z';
    const fixtures: Fixture[] = [
      { id: '', number: 20, status: 'PREPARING', createdAt: at('2026-12-25T06:00:00Z'), acceptedAt: at('2026-12-25T08:59:00Z'), quantities: [2, 3] },
      { id: '', number: 12, status: 'PENDING', createdAt: at(t), quantities: [1] },
      { id: '', number: 11, status: 'PENDING', createdAt: at(t), quantities: [4] },
      { id: '', number: 30, status: 'READY', createdAt: at('2026-12-25T05:00:00Z'), readyAt: at('2026-12-25T05:30:00Z'), quantities: [1] },
      ...Array.from({ length: 8 }, (_, i): Fixture => ({
        id: '', number: 40 + i, status: 'PENDING', createdAt: at(`2026-12-25T09:1${String(i)}:00Z`), quantities: [1],
      })),
    ];
    const { recent } = await setup(fixtures).service.kitchen(undefined, clock(NOW));
    expect(recent).toHaveLength(8);
    expect(recent.map((r) => r.orderNumber)).toEqual([20, 11, 12, 40, 41, 42, 43, 44]);
    expect(recent[0]).toEqual({
      id: id(20),
      orderNumber: 20,
      status: 'PREPARING',
      table: { number: 4, label: 'Window' },
      since: '2026-12-25T08:59:00.000Z',
      itemCount: 5,
    });
    expect(recent.map((r) => r.status)).not.toContain('READY');
  });

  it('returns only the allowlisted fields (no prices, payment, tokens or staff)', async () => {
    const result = await setup([
      { id: '', number: 1, status: 'PENDING', createdAt: at('2026-12-25T09:00:00Z'), quantities: [1] },
    ]).service.kitchen(undefined, clock(NOW));
    expect(Object.keys(result).sort()).toEqual(['businessDate', 'counts', 'generatedAt', 'recent', 'timeZone']);
    expect(Object.keys(result.recent[0] ?? {}).sort()).toEqual(['id', 'itemCount', 'orderNumber', 'since', 'status', 'table']);
    expect(JSON.stringify(result)).not.toMatch(/subtotal|total|payment|token|hash|price|staff|ById/i);
  });

  it('returns an empty dashboard as zeros and an empty list', async () => {
    const result = await setup([]).service.kitchen(undefined, clock(NOW));
    expect(result.counts).toEqual({ pending: 0, preparing: 0, ready: 0, readyToday: 0 });
    expect(result.recent).toEqual([]);
  });

  it('refuses malformed aggregate rows', async () => {
    const { service } = setup([], { counts: [{ pending: '-1', preparing: '0', ready: '0', ready_today: '0' }] });
    await expect(service.kitchen(undefined, clock(NOW))).rejects.toThrow(KITCHEN_ROW_ERROR);
  });
});

describe('assertNoQuery (F19)', () => {
  it('accepts no query at all', () => {
    expect(() => { assertNoQuery({}, '/api/v1/dashboard/kitchen'); }).not.toThrow();
  });

  it.each([
    [{ status: 'PENDING' }, '/api/v1/dashboard/kitchen?status=PENDING'],
    [{ a: ['1', '2'] }, '/api/v1/dashboard/kitchen?a=1&a=2'],
    [{ x: '' }, '/api/v1/dashboard/kitchen?x'],
    [{}, '/api/v1/dashboard/kitchen?=1'],
    [{}, '/api/v1/dashboard/kitchen?&'],
    ['raw', '/api/v1/dashboard/kitchen'],
  ])('rejects %j (%s)', (query, url) => {
    expect(() => { assertNoQuery(query, url); }).toThrow(new BadRequestException(KITCHEN_QUERY_MESSAGE));
  });
});
