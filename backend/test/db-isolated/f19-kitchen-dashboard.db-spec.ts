/**
 * F19 Kitchen dashboard against real PostgreSQL. SEPARATE APPROVAL REQUIRED (Gate 3, approved 2026-12-25).
 *
 * Runs as restaurant_app @ restaurant_test only (connectIsolated refuses anything else). ROLLBACK-ONLY: every fixture is
 * written inside one REPEATABLE READ transaction that always ends with ROLLBACK, so no row is retained. Only the orders
 * sequence advances (nextval is not transactional); the run reports by how much.
 *
 * The service's own snapshot code runs unchanged inside that transaction: each dashboard read opens a SAVEPOINT, the
 * service issues SET TRANSACTION READ ONLY and proves 'repeatable read' + read-only, and ROLLBACK TO SAVEPOINT restores
 * read-write for the next lifecycle step. A separate test runs the unmodified service path (its own transaction) on the
 * committed data and proves the snapshot rejects writes.
 *
 * Deterministic clock: the business day is 2031-03-10 in Asia/Karachi ([2031-03-09T19:00Z, 2031-03-10T19:00Z)), a
 * future day that no retained row can reach, so readyToday is exactly this run's fixtures.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../src/config/env.validation.js';
import type { KitchenDashboard } from '../../src/dashboard/dashboard.types.js';
import { KitchenDashboardService } from '../../src/dashboard/kitchen-dashboard.service.js';
import { Prisma, type PrismaClient } from '../../src/generated/prisma/client.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { connectIsolated } from './isolated-db.ts';

const FIXTURE = 'zz-f12-fixture';
const FIXTURE_TABLE_NUMBER = 8999;
const ZONE = 'Asia/Karachi';
const DAY_START = new Date('2031-03-09T19:00:00.000Z');
const DAY_END = new Date('2031-03-10T19:00:00.000Z');
const NOON = new Date('2031-03-10T07:00:00.000Z');
const ROLLBACK = 'F19-ROLLBACK-ONLY';
const report = (line: string): void => {
  const target = process.env.F19_GATE3_REPORT;
  if (target !== undefined && target !== '') appendFileSync(target, `${line}\n`);
};
const ms = (iso: string, delta = 0) => new Date(new Date(iso).getTime() + delta);

type Tx = Prisma.TransactionClient;
interface Independent {
  pending: number;
  preparing: number;
  ready: number;
  readyToday: number;
}

describe('F19 kitchen dashboard (restaurant_app @ restaurant_test)', () => {
  let prisma: PrismaClient;
  let staff = '';
  let tableId = '';
  let dishId = '';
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
      $transaction: async (fn: (client: Tx) => Promise<KitchenDashboard>) => {
        await tx.$executeRaw`SAVEPOINT f19_read`;
        try {
          return await fn(wrapped);
        } finally {
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT f19_read`;
        }
      },
    };
    return new KitchenDashboardService(fake as unknown as PrismaService, config);
  }

  /** Independent counters written separately from the service SQL (Prisma count API, no shared code). */
  async function independent(tx: Tx): Promise<Independent> {
    const [pending, preparing, ready, readyToday] = await Promise.all([
      tx.order.count({ where: { status: 'PENDING' } }),
      tx.order.count({ where: { status: 'PREPARING' } }),
      tx.order.count({ where: { status: 'READY' } }),
      tx.order.count({ where: { readyAt: { gte: DAY_START, lt: DAY_END } } }),
    ]);
    return { pending, preparing, ready, readyToday };
  }

  async function addOrder(tx: Tx, createdAt: Date, quantities: number[]) {
    const order = await tx.order.create({
      data: {
        tableId,
        trackingTokenHash: randomBytes(32).toString('hex'),
        subtotal: '1.00',
        createdAt,
        items: {
          create: quantities.map((quantity) => ({
            menuItemId: dishId,
            nameSnapshot: `${FIXTURE} f19`,
            unitPriceSnapshot: '1.00',
            quantity,
          })),
        },
      },
      select: { id: true, orderNumber: true },
    });
    return order;
  }

  const prepare = (tx: Tx, id: string, acceptedAt: Date) =>
    tx.order.update({
      where: { id },
      data: { status: 'PREPARING', acceptedById: staff, acceptedAt, inventoryDeductedAt: acceptedAt },
    });
  const markReady = (tx: Tx, id: string, readyAt: Date) =>
    tx.order.update({ where: { id }, data: { status: 'READY', readyById: staff, readyAt } });
  const serve = (tx: Tx, id: string, servedAt: Date) =>
    tx.order.update({ where: { id }, data: { status: 'SERVED', servedById: staff, servedAt } });

  /** Runs `body` in one REPEATABLE READ transaction and always rolls it back. */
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
    prisma = await connectIsolated();
    const [first] = await prisma.user.findMany({ select: { id: true }, orderBy: { createdAt: 'asc' }, take: 1 });
    const table = await prisma.restaurantTable.findFirst({
      where: { number: FIXTURE_TABLE_NUMBER, label: FIXTURE },
      select: { id: true },
    });
    const dish = await prisma.menuItem.findFirst({ where: { name: `${FIXTURE} dish` }, select: { id: true } });
    if (!first || !table || !dish) throw new Error('Refusing to run: the shared F12 fixture is missing.');
    staff = first.id;
    tableId = table.id;
    dishId = dish.id;
  }, 60_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('runs on UTC sessions and the real service snapshot is REPEATABLE READ READ ONLY and rejects writes', async () => {
    const [tz] = await prisma.$queryRaw<{ tz: string }[]>`SELECT current_setting('TimeZone') AS tz`;
    expect(tz?.tz).toBe('UTC');

    // Unmodified service path (own transaction) on committed data, cross-checked in an independent snapshot.
    const real = await new KitchenDashboardService(prisma as unknown as PrismaService, config).kitchen(
      undefined,
      () => NOON,
    );
    const check = await prisma.$transaction((tx) => independent(tx), { isolationLevel: 'RepeatableRead' });
    expect(real.counts).toEqual(check);
    expect(real.recent.length).toBeLessThanOrEqual(8);

    // The same path refuses a write attempted inside its snapshot (25006 read_only_sql_transaction).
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
      new KitchenDashboardService(writer as unknown as PrismaService, config).kitchen(undefined, () => NOON),
    ).rejects.toThrow(/read-only transaction|25006/);
    report(`F19 real snapshot counts=${JSON.stringify(real.counts)} recent=${String(real.recent.length)} tz=UTC`);
  });

  it('follows PENDING -> PREPARING -> READY -> SERVED exactly; readyToday keeps the served order', async () => {
    await rollbackOnly(async (tx) => {
      const base = await independent(tx);
      const read = () => serviceIn(tx).kitchen(undefined, () => NOON);
      const before = await read();
      expect(before.counts).toEqual(base);
      expect(before.businessDate).toBe('2031-03-10');
      expect(before.generatedAt).toBe(NOON.toISOString());

      // Created and accepted before any retained row (so it leads the recent list); made ready on the 2031 day.
      const o = await addOrder(tx, ms('1999-12-31T23:00:00.000Z'), [2, 3]);
      const step = async (delta: Partial<Independent>) => {
        const result = await read();
        expect(result.counts).toEqual({ ...base, ...Object.fromEntries(Object.entries(delta).map(([k, v]) => [k, base[k as keyof Independent] + v])) });
        expect(result.counts).toEqual(await independent(tx));
        return result;
      };
      const pendingView = await step({ pending: 1 });
      expect(pendingView.recent.find((r) => r.id === o.id)).toMatchObject({
        status: 'PENDING',
        since: '1999-12-31T23:00:00.000Z',
        itemCount: 5,
        table: { number: FIXTURE_TABLE_NUMBER, label: FIXTURE },
      });
      await prepare(tx, o.id, ms('1999-12-31T23:10:00.000Z'));
      const preparingView = await step({ preparing: 1 });
      expect(preparingView.recent.find((r) => r.id === o.id)).toMatchObject({
        status: 'PREPARING',
        since: '1999-12-31T23:10:00.000Z',
      });
      await markReady(tx, o.id, ms('2031-03-10T05:20:00.000Z'));
      const readyView = await step({ ready: 1, readyToday: 1 });
      expect(readyView.recent.some((r) => r.id === o.id)).toBe(false);
      await serve(tx, o.id, ms('2031-03-10T05:30:00.000Z'));
      await step({ readyToday: 1 });
    });
  });

  it('uses inclusive start and exclusive end of the Karachi business day', async () => {
    await rollbackOnly(async (tx) => {
      const base = await independent(tx);
      const edges = [
        ['2031-03-09T18:59:59.999Z', false],
        ['2031-03-09T19:00:00.000Z', true],
        ['2031-03-10T18:59:59.999Z', true],
        ['2031-03-10T19:00:00.000Z', false],
      ] as const;
      for (const [at] of edges) {
        const o = await addOrder(tx, ms(at, -3_600_000), [1]);
        await prepare(tx, o.id, ms(at, -1_800_000));
        await markReady(tx, o.id, new Date(at));
        await serve(tx, o.id, ms(at, 60_000));
      }
      const noon = await serviceIn(tx).kitchen(undefined, () => NOON);
      expect(noon.counts.readyToday).toBe(base.readyToday + 2);
      expect(noon.counts).toEqual(await independent(tx));
      // The snapshot instant decides the business day: one ms before Karachi midnight vs midnight itself.
      const lastMs = await serviceIn(tx).kitchen(undefined, () => new Date('2031-03-10T18:59:59.999Z'));
      const nextDay = await serviceIn(tx).kitchen(undefined, () => new Date('2031-03-10T19:00:00.000Z'));
      expect([lastMs.businessDate, lastMs.counts.readyToday]).toEqual(['2031-03-10', base.readyToday + 2]);
      expect(nextDay.businessDate).toBe('2031-03-11');
      expect(nextDay.counts.readyToday).toBe(1); // only the 2031-03-10T19:00:00.000Z order, inclusive start
    });
  });

  it('lists PENDING/PREPARING oldest first with id tie-break, at most 8, summing item quantities', async () => {
    await rollbackOnly(async (tx) => {
      // Older than any retained row, so these fixtures lead the list deterministically.
      const early = '2000-01-01T00:00:00.000Z';
      const tieA = await addOrder(tx, new Date(early), [1]);
      const tieB = await addOrder(tx, new Date(early), [4, 4]);
      const prep = await addOrder(tx, ms(early, -86_400_000), [1]);
      await prepare(tx, prep.id, ms(early, 60_000)); // waiting since accepted_at, not created_at
      const ready = await addOrder(tx, ms(early, -2 * 86_400_000), [9]);
      await prepare(tx, ready.id, ms(early, -2 * 86_400_000 + 1));
      await markReady(tx, ready.id, ms(early, -2 * 86_400_000 + 2));
      for (let i = 0; i < 8; i += 1) await addOrder(tx, ms(early, 120_000 + i), [1]);

      const plans: string[] = [];
      const result = await serviceIn(tx, plans).kitchen(undefined, () => NOON);
      expect(result.recent).toHaveLength(8);
      const [firstTie, secondTie] = [tieA, tieB].sort((a, b) => (a.id < b.id ? -1 : 1));
      expect(result.recent.slice(0, 3).map((r) => r.id)).toEqual([firstTie?.id, secondTie?.id, prep.id]);
      expect(result.recent.find((r) => r.id === tieB.id)?.itemCount).toBe(8);
      expect(result.recent.find((r) => r.id === prep.id)).toMatchObject({ status: 'PREPARING', since: ms(early, 60_000).toISOString() });
      expect(result.recent.some((r) => r.id === ready.id)).toBe(false);
      for (const r of result.recent) expect(r.since).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      const allowed = ['id', 'itemCount', 'orderNumber', 'since', 'status', 'table'];
      for (const r of result.recent) expect(Object.keys(r).sort()).toEqual(allowed);

      // Independent cross-check of order and quantities.
      const expected = await tx.$queryRaw<{ id: string; qty: number }[]>`
        SELECT o.id::text AS id, (SELECT SUM(quantity) FROM order_items WHERE order_id = o.id)::int AS qty
          FROM orders o WHERE o.status IN ('PENDING', 'PREPARING')
         ORDER BY CASE WHEN o.status = 'PENDING' THEN o.created_at ELSE o.accepted_at END, o.id LIMIT 8`;
      expect(result.recent.map((r) => [r.id, r.itemCount])).toEqual(expected.map((e) => [e.id, e.qty]));
      report(`F19 EXPLAIN (ANALYZE, BUFFERS) inside the rollback transaction\n${plans.join('\n')}`);
    });
  });
});
