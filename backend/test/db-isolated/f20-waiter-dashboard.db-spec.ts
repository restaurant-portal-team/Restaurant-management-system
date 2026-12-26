/**
 * F20 Waiter dashboard against real PostgreSQL. SEPARATE APPROVAL REQUIRED (Gate 3, approved 2026-12-25).
 *
 * Runs as restaurant_app @ restaurant_test only (connectIsolated refuses anything else). ROLLBACK-ONLY for every
 * dashboard test: fixtures are written inside one REPEATABLE READ transaction that always ends with ROLLBACK, and the
 * real service snapshot runs inside it behind a SAVEPOINT (it issues SET TRANSACTION READ ONLY, proves the settings,
 * and ROLLBACK TO SAVEPOINT restores read-write for the next step). Only the orders sequence advances.
 *
 * The single exception is the concurrent-serve test: other connections cannot see uncommitted rows, so it commits
 * throw-away orders on the shared inactive fixture table and removes exactly those ids afterwards (the approved F14
 * live pattern). No pre-existing row is changed or removed.
 *
 * Deterministic clock: business day 2031-03-10 in Asia/Karachi ([2031-03-09T19:00Z, 2031-03-10T19:00Z)), a future day
 * no retained row can reach, so servedByYouToday is exactly this run's fixtures.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { ConflictException, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../src/config/env.validation.js';
import type { WaiterDashboard } from '../../src/dashboard/dashboard.types.js';
import { WaiterDashboardService } from '../../src/dashboard/waiter-dashboard.service.js';
import { Prisma, type PrismaClient } from '../../src/generated/prisma/client.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { WaiterService } from '../../src/waiter/waiter.service.js';
import { cancelRetainedPendingOrders, connectIsolated } from './isolated-db.ts';

const FIXTURE = 'zz-f12-fixture';
const FIXTURE_TABLE_NUMBER = 8999;
const ZONE = 'Asia/Karachi';
const DAY_START = new Date('2031-03-09T19:00:00.000Z');
const DAY_END = new Date('2031-03-10T19:00:00.000Z');
const NOON = new Date('2031-03-10T07:00:00.000Z');
const ROLLBACK = 'F20-ROLLBACK-ONLY';
const report = (line: string): void => {
  const target = process.env.F20_GATE3_REPORT;
  if (target !== undefined && target !== '') appendFileSync(target, `${line}\n`);
};
const ms = (iso: string, delta = 0) => new Date(new Date(iso).getTime() + delta);

type Tx = Prisma.TransactionClient;
type Counts = WaiterDashboard['counts'];

describe('F20 waiter dashboard (restaurant_app @ restaurant_test)', () => {
  let prisma: PrismaClient;
  let waiterA = '';
  let waiterB = '';
  let tableId = '';
  let dishId = '';
  const committed: string[] = [];
  const config = { get: () => ZONE } as unknown as ConfigService<AppConfig, true>;

  /** Runs the real service snapshot inside `tx` (SAVEPOINT ... ROLLBACK TO SAVEPOINT), optionally with EXPLAIN. */
  function serviceIn(tx: Tx, plans?: string[]) {
    const wrapped = new Proxy(tx, {
      get(target, prop) {
        if (prop === '$queryRaw' && plans !== undefined) {
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const sql = strings.join('?');
            if (!sql.includes('current_setting')) {
              const explain = Prisma.sql(
                [`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${strings[0] ?? ''}`, ...strings.slice(1)],
                ...values,
              );
              const plan = await target.$queryRaw<{ 'QUERY PLAN': string }[]>(explain);
              plans.push(`--- ${sql.replace(/\s+/g, ' ').slice(0, 80)}\n${plan.map((r) => r['QUERY PLAN']).join('\n')}`);
            }
            return target.$queryRaw(strings, ...values);
          };
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const fake = {
      $transaction: async (fn: (client: Tx) => Promise<WaiterDashboard>) => {
        await tx.$executeRaw`SAVEPOINT f20_read`;
        try {
          return await fn(wrapped);
        } finally {
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT f20_read`;
        }
      },
    };
    return new WaiterDashboardService(fake as unknown as PrismaService, config);
  }

  /** Independent counters (Prisma API, no shared SQL with the service). */
  async function independent(tx: Tx | PrismaClient, waiter: string, start = DAY_START, end = DAY_END): Promise<Counts> {
    const active: Prisma.OrderWhereInput = { status: { in: ['PENDING', 'PREPARING', 'READY'] } };
    const [pending, preparing, ready, tables, servedByYouToday] = await Promise.all([
      tx.order.count({ where: { status: 'PENDING' } }),
      tx.order.count({ where: { status: 'PREPARING' } }),
      tx.order.count({ where: { status: 'READY' } }),
      tx.order.findMany({ where: active, distinct: ['tableId'], select: { tableId: true } }),
      tx.order.count({ where: { servedById: waiter, servedAt: { gte: start, lt: end } } }),
    ]);
    return {
      activeTables: tables.length,
      activeOrders: pending + preparing + ready,
      pending,
      preparing,
      ready,
      servedByYouToday,
    };
  }

  async function addOrder(tx: Tx | PrismaClient, createdAt: Date, quantities: number[], table = tableId) {
    return tx.order.create({
      data: {
        tableId: table,
        trackingTokenHash: randomBytes(32).toString('hex'),
        subtotal: '1.00',
        createdAt,
        items: {
          create: quantities.map((quantity) => ({
            menuItemId: dishId,
            nameSnapshot: `${FIXTURE} f20`,
            unitPriceSnapshot: '1.00',
            quantity,
          })),
        },
      },
      select: { id: true, orderNumber: true },
    });
  }
  const prepare = (tx: Tx | PrismaClient, id: string, at: Date) =>
    tx.order.update({ where: { id }, data: { status: 'PREPARING', acceptedById: waiterA, acceptedAt: at, inventoryDeductedAt: at } });
  const markReady = (tx: Tx | PrismaClient, id: string, at: Date) =>
    tx.order.update({ where: { id }, data: { status: 'READY', readyById: waiterA, readyAt: at } });
  const serve = (tx: Tx, id: string, waiter: string, at: Date) =>
    tx.order.update({ where: { id }, data: { status: 'SERVED', servedById: waiter, servedAt: at } });
  async function readyOrder(tx: Tx | PrismaClient, readyAt: Date, quantities = [1]) {
    const o = await addOrder(tx, ms(readyAt.toISOString(), -120_000), quantities);
    await prepare(tx, o.id, ms(readyAt.toISOString(), -60_000));
    await markReady(tx, o.id, readyAt);
    return o;
  }

  async function rollbackOnly(body: (tx: Tx) => Promise<void>) {
    await expect(
      prisma.$transaction(
        async (tx) => {
          await body(tx);
          throw new Error(ROLLBACK);
        },
        { isolationLevel: 'RepeatableRead', timeout: 60_000, maxWait: 5_000 },
      ),
    ).rejects.toThrow(ROLLBACK);
  }

  beforeAll(async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    prisma = await connectIsolated();
    // The service receives the session id; the WAITER role itself is enforced by RolesGuard (e2e). Any two users do.
    const [first, second] = await prisma.user.findMany({ select: { id: true }, orderBy: { createdAt: 'asc' }, take: 2 });
    const table = await prisma.restaurantTable.findFirst({
      where: { number: FIXTURE_TABLE_NUMBER, label: FIXTURE },
      select: { id: true },
    });
    const dish = await prisma.menuItem.findFirst({ where: { name: `${FIXTURE} dish` }, select: { id: true } });
    if (!first || !second || !table || !dish) throw new Error('Refusing to run: the shared F12 fixture is missing.');
    waiterA = first.id;
    waiterB = second.id;
    tableId = table.id;
    dishId = dish.id;
  }, 60_000);

  afterAll(async () => {
    // Only the concurrent-serve test commits rows (F14 live pattern).
    // Maintenance Phase 5 (D5): DELETE is revoked for the runtime role; run rows are retained and retired instead.
    if (waiterA !== '') await cancelRetainedPendingOrders(prisma, committed, waiterA);
    await prisma.$disconnect();
  }, 60_000);

  it('runs on UTC sessions; the real snapshot is REPEATABLE READ READ ONLY, matches independent counts, rejects writes', async () => {
    const [tz] = await prisma.$queryRaw<{ tz: string }[]>`SELECT current_setting('TimeZone') AS tz`;
    expect(tz?.tz).toBe('UTC');
    const real = await new WaiterDashboardService(prisma as unknown as PrismaService, config).waiter(waiterA, undefined, () => NOON);
    const check = await prisma.$transaction((tx) => independent(tx, waiterA), { isolationLevel: 'RepeatableRead' });
    expect(real.counts).toEqual(check);
    expect(real.counts.activeOrders).toBe(real.counts.pending + real.counts.preparing + real.counts.ready);
    expect(real.ready.length).toBeLessThanOrEqual(8);

    const writer = new Proxy(prisma, {
      get(target, prop) {
        if (prop === '$transaction') {
          return (fn: (tx: Tx) => Promise<unknown>, opts: unknown) =>
            target.$transaction(async (tx) => {
              const result = await fn(tx);
              await tx.$executeRaw`UPDATE orders SET version = version WHERE false`;
              return result;
            }, opts as never);
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    await expect(
      new WaiterDashboardService(writer as unknown as PrismaService, config).waiter(waiterA, undefined, () => NOON),
    ).rejects.toThrow(/read-only transaction|25006/);
    report(`F20 real snapshot counts=${JSON.stringify(real.counts)} ready=${String(real.ready.length)} tz=UTC`);
  });

  it('follows the lifecycle; several orders on one table count as one active table; active = P + P + R', async () => {
    await rollbackOnly(async (tx) => {
      const read = async (waiter = waiterA) => {
        const result = await serviceIn(tx).waiter(waiter, undefined, () => NOON);
        expect(result.counts).toEqual(await independent(tx, waiter));
        expect(result.counts.activeOrders).toBe(result.counts.pending + result.counts.preparing + result.counts.ready);
        return result.counts;
      };
      const base = await read();
      const tableHadActive = (await tx.order.count({ where: { tableId, status: { in: ['PENDING', 'PREPARING', 'READY'] } } })) > 0;
      const tablesWithFixture = base.activeTables + (tableHadActive ? 0 : 1);

      const o1 = await addOrder(tx, ms('1999-12-31T22:00:00.000Z'), [2, 3]);
      const o2 = await addOrder(tx, ms('1999-12-31T22:01:00.000Z'), [1]); // same table
      expect(await read()).toMatchObject({ pending: base.pending + 2, activeOrders: base.activeOrders + 2, activeTables: tablesWithFixture });

      await prepare(tx, o1.id, ms('1999-12-31T22:10:00.000Z'));
      expect(await read()).toMatchObject({ pending: base.pending + 1, preparing: base.preparing + 1, activeTables: tablesWithFixture });
      await markReady(tx, o1.id, ms('2031-03-10T05:20:00.000Z'));
      expect(await read()).toMatchObject({ ready: base.ready + 1, activeOrders: base.activeOrders + 2 });
      await serve(tx, o1.id, waiterA, ms('2031-03-10T05:30:00.000Z'));
      expect(await read()).toMatchObject({ ready: base.ready, activeOrders: base.activeOrders + 1, servedByYouToday: base.servedByYouToday + 1 });
      await tx.order.update({ where: { id: o2.id }, data: { status: 'CANCELLED', cancelledAt: ms('2031-03-10T05:31:00.000Z') } });
      expect(await read()).toMatchObject({ activeOrders: base.activeOrders, activeTables: base.activeTables, servedByYouToday: base.servedByYouToday + 1 });
      // The other waiter's personal count is unaffected.
      expect((await read(waiterB)).servedByYouToday).toBe(0);
    });
  });

  it('Served by You Today: two waiters are isolated and the Karachi day is [start, end)', async () => {
    await rollbackOnly(async (tx) => {
      const edges: [string, string][] = [
        ['2031-03-09T18:59:59.999Z', waiterA], // previous day
        ['2031-03-09T19:00:00.000Z', waiterA], // start, included
        ['2031-03-10T18:59:59.999Z', waiterA], // last ms, included
        ['2031-03-10T19:00:00.000Z', waiterA], // next day
        ['2031-03-10T08:00:00.000Z', waiterB],
        ['2031-03-10T09:00:00.000Z', waiterB],
        ['2031-03-10T10:00:00.000Z', waiterB],
      ];
      for (const [at, waiter] of edges) {
        const o = await readyOrder(tx, ms(at, -600_000));
        await serve(tx, o.id, waiter, new Date(at));
      }
      const a = await serviceIn(tx).waiter(waiterA, undefined, () => NOON);
      const b = await serviceIn(tx).waiter(waiterB, undefined, () => NOON);
      expect([a.businessDate, a.counts.servedByYouToday, b.counts.servedByYouToday]).toEqual(['2031-03-10', 2, 3]);
      expect(a.counts).toEqual(await independent(tx, waiterA));
      expect(b.counts).toEqual(await independent(tx, waiterB));
      const lastMs = await serviceIn(tx).waiter(waiterA, undefined, () => new Date('2031-03-10T18:59:59.999Z'));
      const midnight = await serviceIn(tx).waiter(waiterA, undefined, () => new Date('2031-03-10T19:00:00.000Z'));
      expect([lastMs.businessDate, lastMs.counts.servedByYouToday]).toEqual(['2031-03-10', 2]);
      expect([midnight.businessDate, midnight.counts.servedByYouToday]).toEqual(['2031-03-11', 1]);
    });
  });

  it('lists READY only, oldest ready_at first, id tie-break, at most 8, summing quantities (with EXPLAIN)', async () => {
    await rollbackOnly(async (tx) => {
      // Older than any retained row, so these fixtures lead the list deterministically.
      const early = new Date('2000-01-01T00:00:00.000Z');
      const tieA = await readyOrder(tx, early, [1]);
      const tieB = await readyOrder(tx, early, [4, 4]);
      const preparingOnly = await addOrder(tx, ms('1999-01-01T00:00:00.000Z'), [1]);
      await prepare(tx, preparingOnly.id, ms('1999-01-01T00:01:00.000Z'));
      for (let i = 0; i < 8; i += 1) await readyOrder(tx, ms(early.toISOString(), 60_000 + i));

      const plans: string[] = [];
      const result = await serviceIn(tx, plans).waiter(waiterA, undefined, () => NOON);
      expect(result.ready).toHaveLength(8);
      const [first, second] = [tieA, tieB].sort((x, y) => (x.id < y.id ? -1 : 1));
      expect(result.ready.slice(0, 2).map((r) => r.id)).toEqual([first?.id, second?.id]);
      expect(result.ready.find((r) => r.id === tieB.id)).toMatchObject({
        itemCount: 8,
        readyAt: early.toISOString(),
        table: { number: FIXTURE_TABLE_NUMBER, label: FIXTURE },
      });
      expect(result.ready.some((r) => r.id === preparingOnly.id)).toBe(false);
      for (const r of result.ready) {
        expect(Object.keys(r).sort()).toEqual(['id', 'itemCount', 'orderNumber', 'readyAt', 'table']);
        expect(r.readyAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      }
      const expected = await tx.$queryRaw<{ id: string; qty: number }[]>`
        SELECT o.id::text AS id, (SELECT SUM(quantity) FROM order_items WHERE order_id = o.id)::int AS qty
          FROM orders o WHERE o.status = 'READY' ORDER BY o.ready_at, o.id LIMIT 8`;
      expect(result.ready.map((r) => [r.id, r.itemCount])).toEqual(expected.map((e) => [e.id, e.qty]));
      expect(JSON.stringify(result)).not.toMatch(/subtotal|payment|token|hash|price|ById/i);
      report(`F20 EXPLAIN (ANALYZE, BUFFERS) inside the rollback transaction\n${plans.join('\n')}`);
    });
  });

  it('concurrent serving by two waiters: one transition, one personal count, invalid transitions refused', async () => {
    const waiter = new WaiterService(prisma as unknown as PrismaService);
    const dashboard = new WaiterDashboardService(prisma as unknown as PrismaService, config);
    const now = () => new Date();
    const [beforeA, beforeB] = [await dashboard.waiter(waiterA, undefined, now), await dashboard.waiter(waiterB, undefined, now)];

    const order = await readyOrder(prisma, new Date(Date.now() - 60_000));
    const pending = await addOrder(prisma, new Date(), [1]);
    committed.push(order.id, pending.id);
    const ready = await dashboard.waiter(waiterA, undefined, now);
    expect(ready.counts.ready).toBe(beforeA.counts.ready + 1);
    expect(ready.ready.some((r) => r.id === order.id)).toBe(true);

    const actors = Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? waiterA : waiterB));
    const results = await Promise.allSettled(actors.map((actor) => waiter.markServed(order.id, actor)));
    expect(results.filter((r) => r.status === 'fulfilled' && !r.value.replayed)).toHaveLength(1);
    const row = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, select: { servedById: true, version: true } });
    expect(row.version).toBe(1);
    results.forEach((r, i) => {
      if (actors[i] === row.servedById) expect(r.status).toBe('fulfilled');
      else expect(r.status === 'rejected' && r.reason instanceof ConflictException).toBe(true);
    });
    // Invalid transitions: a PENDING order cannot be served; a SERVED one cannot be served by the other waiter.
    await expect(waiter.markServed(pending.id, waiterA)).rejects.toBeInstanceOf(ConflictException);
    const loser = row.servedById === waiterA ? waiterB : waiterA;
    await expect(waiter.markServed(order.id, loser)).rejects.toBeInstanceOf(ConflictException);

    const [afterA, afterB] = [await dashboard.waiter(waiterA, undefined, now), await dashboard.waiter(waiterB, undefined, now)];
    const winnerA = row.servedById === waiterA;
    expect(afterA.counts.servedByYouToday).toBe(beforeA.counts.servedByYouToday + (winnerA ? 1 : 0));
    expect(afterB.counts.servedByYouToday).toBe(beforeB.counts.servedByYouToday + (winnerA ? 0 : 1));
    expect(afterA.counts.ready).toBe(beforeA.counts.ready);
    expect(afterA.counts.pending).toBe(beforeA.counts.pending + 1);
    expect(afterA.ready.some((r) => r.id === order.id)).toBe(false);
    report(`F20 concurrent serve: 8 attempts, 1 transition, winner=${winnerA ? 'A' : 'B'}, personal counts +1/+0`);
  });
});
