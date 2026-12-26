/**
 * F18 Owner dashboard against real PostgreSQL. SEPARATE APPROVAL REQUIRED (Gate 2, approved 2026-12-25).
 *
 * Runs as restaurant_app @ restaurant_test only (connectIsolated refuses anything else). The dashboard aggregates the
 * whole database, so every financial assertion is a DELTA between a snapshot before and after this run's fixtures
 * (the isolated suite runs files one at a time, so nothing else writes in between). Retained rows of earlier runs
 * therefore cannot corrupt the expected values.
 *
 * Fixtures (five orders on the shared F12 fixture table, two run-specific dishes A and B):
 *   O1 SERVED, paid with discount 100.00: A 1000 x 0.50 + B 500 x 1.00 = 1000.00 -> net 900.00
 *   O2 SERVED, paid without discount: A (renamed snapshot) 901 x 0.50 = 450.50 -> net 450.50
 *   O3 SERVED, paid with discount 0.33: B 3 x 111.11 = 333.33 -> net 333.00
 *   O4 SERVED, unpaid: A 20 x 0.50 = 10.00;   O5 PENDING: A 10 x 0.50 = 5.00
 *   O6 CANCELLED (temporary, deleted afterwards): A 10 x 0.50 = 5.00
 * Expected deltas: paid sales +1683.50, discounts +100.33, paid orders +3, total orders +5 (O6 excluded), cancelled +1,
 * pending +1, served-unpaid +1.
 *
 * PERMANENT DATA per run (payments and referenced dishes cannot be deleted by restaurant_app): 2 menu items (archived
 * afterwards), 3 orders, 4 order items, 3 payments = 12 rows. afterAll deletes only the unpaid orders this run created
 * (O4, O5, O6 and the snapshot probe) and their items, after an ownership check. No other row, stock, movement, alert or
 * permission is touched.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { BillingService } from '../../src/billing/billing.service.js';
import type { AppConfig } from '../../src/config/env.validation.js';
import { DashboardService, SNAPSHOT_OPTIONS } from '../../src/dashboard/dashboard.service.js';
import type { OwnerDashboard } from '../../src/dashboard/dashboard.types.js';
import { Prisma, type PrismaClient } from '../../src/generated/prisma/client.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { cancelRetainedPendingOrders, connectIsolated } from './isolated-db.ts';

const RUN = `zz-f18-${randomBytes(4).toString('hex')}`;
const FIXTURE = 'zz-f12-fixture';
const FIXTURE_TABLE_NUMBER = 8999;
const NO_ROW = '00000000-0000-7000-8000-000000000000';
const ZONE = 'Asia/Karachi';

const cents = (amount: string): bigint => BigInt(amount.replace('.', ''));
const text = (value: bigint): string =>
  `${(value / 100n).toString()}.${(value % 100n).toString().padStart(2, '0')}`;
const halfUp = (a: bigint, b: bigint): bigint => (2n * a + b) / (2n * b);
/** Evidence (values and query plans, no credentials) goes to F18_GATE2_REPORT when set. */
const report = (line: string): void => {
  const target = process.env.F18_GATE2_REPORT;
  if (target !== undefined && target !== '') appendFileSync(target, `${line}\n`);
};

describe('F18 owner dashboard (restaurant_app @ restaurant_test)', () => {
  let prisma: PrismaClient;
  let owner = '';
  let tableId = '';
  let categoryId = '';
  const dishes: string[] = [];
  const unpaidOrders: string[] = [];
  const plans: string[] = [];

  const config = { get: () => ZONE } as unknown as ConfigService<AppConfig, true>;
  const service = (client: unknown = prisma) => new DashboardService(client as PrismaService, config);
  const read = (query: Parameters<DashboardService['owner']>[0] = {}, now = new Date()) =>
    service().owner(query, undefined, now);

  async function addOrder(
    status: 'PENDING' | 'SERVED' | 'CANCELLED',
    subtotal: string,
    items: { dish: number; name: string; price: string; quantity: number }[],
  ) {
    const at = new Date();
    const order = await prisma.order.create({
      data: {
        tableId,
        trackingTokenHash: randomBytes(32).toString('hex'),
        subtotal,
        status,
        ...(status === 'SERVED'
          ? {
              acceptedById: owner,
              acceptedAt: at,
              inventoryDeductedAt: at,
              readyById: owner,
              readyAt: at,
              servedById: owner,
              servedAt: at,
            }
          : {}),
        ...(status === 'CANCELLED' ? { cancelledById: owner, cancelledAt: at, cancelReason: `${RUN} test` } : {}),
        items: {
          create: items.map((item) => ({
            menuItemId: dishes[item.dish] ?? '',
            nameSnapshot: item.name,
            unitPriceSnapshot: item.price,
            quantity: item.quantity,
          })),
        },
      },
      select: { id: true },
    });
    return order.id;
  }

  /**
   * Wraps the client so the dashboard's own transaction can be observed: `afterFirstAggregate` runs once, after the
   * first aggregate query of the snapshot; `explain` records EXPLAIN (ANALYZE, BUFFERS) of every exact service query.
   */
  function observed(options: { afterFirstAggregate?: () => Promise<void>; explain?: boolean }) {
    let fired = false;
    const wrapTx = (tx: Prisma.TransactionClient) =>
      new Proxy(tx, {
        get(target, prop) {
          if (prop !== '$queryRaw') {
            const value: unknown = Reflect.get(target, prop);
            return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          }
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const rows: unknown = await target.$queryRaw(strings, ...values);
            const sql = strings.join('?');
            if (options.explain === true && !sql.includes('current_setting')) {
              const explain = Prisma.sql(
                [`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${strings[0] ?? ''}`, ...strings.slice(1)],
                ...values,
              );
              const plan = await target.$queryRaw<{ 'QUERY PLAN': string }[]>(explain);
              plans.push(`--- ${sql.replace(/\s+/g, ' ').slice(0, 90)}\n${plan.map((r) => r['QUERY PLAN']).join('\n')}`);
            }
            if (!fired && options.afterFirstAggregate !== undefined && sql.includes('served_unpaid')) {
              fired = true;
              await options.afterFirstAggregate();
            }
            return rows;
          };
        },
      });
    return new Proxy(prisma, {
      get(target, prop) {
        if (prop === '$transaction') {
          return (fn: (tx: Prisma.TransactionClient) => Promise<unknown>, opts: unknown) =>
            target.$transaction((tx) => fn(wrapTx(tx)), opts as never);
        }
        const value: unknown = Reflect.get(target, prop);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  beforeAll(async () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    prisma = await connectIsolated();
    const [first] = await prisma.user.findMany({ select: { id: true }, orderBy: { createdAt: 'asc' }, take: 1 });
    const table = await prisma.restaurantTable.findFirst({
      where: { number: FIXTURE_TABLE_NUMBER, label: FIXTURE },
      select: { id: true },
    });
    const dish = await prisma.menuItem.findFirst({ where: { name: `${FIXTURE} dish` }, select: { categoryId: true } });
    if (!first || !table || !dish) throw new Error('Refusing to run: the shared F12 fixture is missing.');
    owner = first.id;
    tableId = table.id;
    categoryId = dish.categoryId;
    for (const suffix of ['dish a', 'dish b']) {
      const name = `${RUN} ${suffix}`;
      const created = await prisma.menuItem.create({
        data: { categoryId, name, nameKey: name, price: '0.50', isAvailable: false },
        select: { id: true },
      });
      dishes.push(created.id);
    }
  }, 60_000);

  afterAll(async () => {
    // Ownership check: only unpaid orders of this run whose every item carries this run's name snapshot.
    const own = await prisma.order.findMany({
      where: { id: { in: unpaidOrders }, payment: { is: null }, tableId },
      select: { id: true, items: { select: { nameSnapshot: true } } },
    });
    const deletable = own.filter((o) => o.items.every((i) => i.nameSnapshot.startsWith(`${RUN} `))).map((o) => o.id);
    // Maintenance Phase 5 (D5): DELETE is revoked for the runtime role; run rows are retained and retired instead.
    if (owner !== '') await cancelRetainedPendingOrders(prisma, deletable, owner);
    await prisma.menuItem.updateMany({ where: { id: { in: dishes } }, data: { isArchived: true, isAvailable: false } });
    if (plans.length > 0) report(`F18 EXPLAIN PLANS (restaurant_test)\n${plans.join('\n')}`);
    await prisma.$disconnect();
  }, 60_000);

  it('matches the hand-calculated deltas for sales, discounts, counts, average, chart and top dishes', async () => {
    const before = await read();
    const prevMonthBefore = await read({ period: 'previousMonth' });

    const billing = new BillingService(prisma as unknown as PrismaService);
    const o1 = await addOrder('SERVED', '1000.00', [
      { dish: 0, name: `${RUN} Karahi`, price: '0.50', quantity: 1000 },
      { dish: 1, name: `${RUN} Karahi`, price: '1.00', quantity: 500 },
    ]);
    const o2 = await addOrder('SERVED', '450.50', [
      { dish: 0, name: `${RUN} Karahi Special`, price: '0.50', quantity: 901 },
    ]);
    const o3 = await addOrder('SERVED', '333.33', [{ dish: 1, name: `${RUN} Karahi`, price: '111.11', quantity: 3 }]);
    unpaidOrders.push(await addOrder('SERVED', '10.00', [{ dish: 0, name: `${RUN} A`, price: '0.50', quantity: 20 }]));
    unpaidOrders.push(await addOrder('PENDING', '5.00', [{ dish: 0, name: `${RUN} A`, price: '0.50', quantity: 10 }]));
    // Temporary sixth order (deleted afterwards, never paid): a cancellation in the window counts only as cancelled.
    unpaidOrders.push(await addOrder('CANCELLED', '5.00', [{ dish: 0, name: `${RUN} A`, price: '0.50', quantity: 10 }]));
    await billing.recordPayment(o1, { discount: '100.00', discountReason: `${RUN} test` }, owner);
    await billing.recordPayment(o2, {}, owner);
    await billing.recordPayment(o3, { discount: '0.33', discountReason: `${RUN} test` }, owner);

    const after = await read();
    const f0 = before.financial;
    const f1 = after.financial;
    const delta = (a: string, b: string) => text(cents(b) - cents(a));
    expect(delta(f0.paidSales.current, f1.paidSales.current)).toBe('1683.50');
    expect(delta(f0.discounts.current, f1.discounts.current)).toBe('100.33');
    expect(f1.paidOrders.current - f0.paidOrders.current).toBe(3);
    expect(f1.totalOrders.current - f0.totalOrders.current).toBe(5);
    expect(after.operational.pendingOrders - before.operational.pendingOrders).toBe(1);
    expect(after.operational.servedUnpaidOrders - before.operational.servedUnpaidOrders).toBe(1);
    expect(f1.cancelledOrders.current - f0.cancelledOrders.current).toBe(1);
    // The previous (comparison) window lies before today: fixtures cannot change it.
    expect(f1.paidSales.previous).toBe(f0.paidSales.previous);

    // Dashboard-wide average = (baseline sales + 1683.50) / (baseline paid orders + 3), half up to cents.
    const expectedAverage = halfUp(cents(f0.paidSales.current) + 168_350n, BigInt(f0.paidOrders.current + 3));
    expect(f1.averagePaidOrderValue.current).toBe(text(expectedAverage));
    expect(text(halfUp(168_350n, 3n))).toBe('561.17'); // the three fixtures alone

    // Chart: today's bar grows by exactly the net amount; every other day is unchanged.
    const today = after.period.to;
    for (const [i, day] of after.salesChart.days.entries()) {
      const old = before.salesChart.days[i];
      expect(day.date).toBe(old?.date);
      expect(delta(old?.paidSales ?? '0.00', day.paidSales)).toBe(day.date === today ? '1683.50' : '0.00');
    }
    const chartSum = after.salesChart.days.find((d) => d.date === today)?.paidSales;
    expect(chartSum).toBe(f1.paidSales.current);

    // Top dishes. The whole top five equals an independent calculation from the paid cohort rows (retained rows of
    // earlier runs included); this run's dishes are checked at their independently calculated rank, which may be below
    // five when earlier same-day runs tie (SM-TIME-01 Gate E: no assumption that new fixtures reach the top five).
    const items = await prisma.orderItem.findMany({
      where: {
        order: {
          paymentStatus: 'PAID',
          status: { not: 'CANCELLED' },
          payment: { is: { paidAt: { gte: new Date(after.period.start), lt: new Date(after.period.end) } } },
        },
      },
      select: { id: true, menuItemId: true, nameSnapshot: true, unitPriceSnapshot: true, quantity: true, order: { select: { createdAt: true } } },
    });
    const groups = new Map<string, { quantity: number; gross: bigint; latest: (typeof items)[number] }>();
    for (const item of items) {
      const g = groups.get(item.menuItemId) ?? { quantity: 0, gross: 0n, latest: item };
      g.quantity += item.quantity;
      g.gross += cents(item.unitPriceSnapshot.toFixed(2)) * BigInt(item.quantity);
      const newer =
        item.order.createdAt > g.latest.order.createdAt ||
        (item.order.createdAt.getTime() === g.latest.order.createdAt.getTime() && item.id > g.latest.id);
      if (newer) g.latest = item;
      groups.set(item.menuItemId, g);
    }
    const ranking = [...groups.entries()]
      .sort(([ia, a], [ib, b]) => b.quantity - a.quantity || (b.gross > a.gross ? 1 : b.gross < a.gross ? -1 : 0) || (ia < ib ? -1 : 1))
      .map(([id, g], i) => ({ id, rank: i + 1, name: g.latest.nameSnapshot, quantity: g.quantity, grossSales: text(g.gross) }));
    const expectedTop = ranking.slice(0, 5).map((r) => ({ rank: r.rank, name: r.name, quantity: r.quantity, grossSales: r.grossSales }));
    expect(after.topDishes).toEqual(expectedTop);
    // This run's dish A (renamed) is one group with its latest name; dish B, same old name, is another group.
    const dishA = ranking.find((r) => r.id === dishes[0]);
    expect(dishA).toMatchObject({ name: `${RUN} Karahi Special`, quantity: 1901, grossSales: '950.50' });
    const shownA = after.topDishes.find((d) => d.name === `${RUN} Karahi Special`);
    if ((dishA?.rank ?? 99) <= 5) expect(shownA).toEqual({ rank: dishA?.rank, name: dishA?.name, quantity: 1901, grossSales: '950.50' });
    else expect(shownA).toBeUndefined(); // ranked below five by quantity, gross or the menu item id tie-break
    report(`F18 TOP DISHES this run's dish A rank ${String(dishA?.rank)} of ${String(ranking.length)} (top five exact)`);
    expect(groups.get(dishes[1] ?? '')).toMatchObject({ quantity: 503, gross: 83_333n });
    expect(groups.get(dishes[1] ?? '')?.latest.nameSnapshot).toBe(`${RUN} Karahi`);

    // Period-independent operational counts; other periods unaffected by today's payments.
    const prevMonthAfter = await read({ period: 'previousMonth' });
    expect(prevMonthAfter.operational).toEqual(after.operational);
    expect(prevMonthAfter.financial).toEqual(prevMonthBefore.financial);
    const custom = await read({ period: 'custom', from: after.period.from, to: after.period.to });
    expect(custom.financial.paidSales.current).toBe(f1.paidSales.current);
    report(
      `F18 GATE 2 VALUES before/after: paidSales ${f0.paidSales.current} -> ${f1.paidSales.current}; discounts ` +
        `${f0.discounts.current} -> ${f1.discounts.current}; paidOrders ${String(f0.paidOrders.current)} -> ` +
        `${String(f1.paidOrders.current)}; totalOrders ${String(f0.totalOrders.current)} -> ` +
        `${String(f1.totalOrders.current)}; cancelled ${String(f0.cancelledOrders.current)} -> ` +
        `${String(f1.cancelledOrders.current)}; average ${String(f0.averagePaidOrderValue.current)} -> ` +
        `${String(f1.averagePaidOrderValue.current)} (expected ${text(expectedAverage)}); pending ` +
        `${String(before.operational.pendingOrders)} -> ${String(after.operational.pendingOrders)}; servedUnpaid ` +
        `${String(before.operational.servedUnpaidOrders)} -> ${String(after.operational.servedUnpaidOrders)}`,
    );
  });

  it('uses [start, end): a payment exactly at the window end is excluded, one millisecond later it is included', async () => {
    const payments = await prisma.payment.findMany({
      where: { order: { items: { some: { nameSnapshot: { startsWith: `${RUN} ` } } } } },
      select: { paidAt: true, totalAmount: true },
      orderBy: { paidAt: 'asc' },
    });
    expect(payments).toHaveLength(3);
    const first = payments[0];
    if (first === undefined) throw new Error('missing fixture payment');
    const atEnd = await read({}, first.paidAt);
    const justAfter = await read({}, new Date(first.paidAt.getTime() + 1));
    const included = payments
      .filter((p) => p.paidAt.getTime() < first.paidAt.getTime() + 1)
      .reduce((sum, p) => sum + cents(p.totalAmount.toFixed(2)), 0n);
    expect(text(cents(justAfter.financial.paidSales.current) - cents(atEnd.financial.paidSales.current))).toBe(
      text(included),
    );
    expect(justAfter.financial.paidOrders.current - atEnd.financial.paidOrders.current).toBe(
      payments.filter((p) => p.paidAt.getTime() === first.paidAt.getTime()).length,
    );
  });

  it('reads one REPEATABLE READ snapshot: a commit during the request is not mixed in', async () => {
    const baseline = await read();
    let probe = '';
    const result = await service(
      observed({
        afterFirstAggregate: async () => {
          probe = await addOrder('PENDING', '5.00', [{ dish: 0, name: `${RUN} probe`, price: '0.50', quantity: 10 }]);
          unpaidOrders.push(probe);
        },
      }),
    ).owner({}, undefined, new Date());
    expect(probe).not.toBe('');
    // The probe committed after the snapshot began: neither the later order count nor the operational count sees it.
    expect(result.financial.totalOrders.current).toBe(baseline.financial.totalOrders.current);
    expect(result.operational.pendingOrders).toBe(baseline.operational.pendingOrders);
    const fresh: OwnerDashboard = await read();
    expect(fresh.financial.totalOrders.current).toBe(baseline.financial.totalOrders.current + 1);
    expect(fresh.operational.pendingOrders).toBe(baseline.operational.pendingOrders + 1);
  });

  it('the snapshot transaction is enforced read-only by PostgreSQL', async () => {
    let failure: unknown = null;
    await prisma
      .$transaction(async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        const [settings] = await tx.$queryRaw<{ iso: string; ro: string }[]>`
          SELECT current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro`;
        expect(settings).toEqual({ iso: 'repeatable read', ro: 'on' });
        await tx.$executeRaw`UPDATE orders SET version = version WHERE id = ${NO_ROW}::uuid`;
      }, SNAPSHOT_OPTIONS)
      .catch((error: unknown) => {
        failure = error;
      });
    expect(String(failure)).toMatch(/read-only transaction|25006/);
  });

  it('records the query plans of every dashboard query (EXPLAIN ANALYZE inside the read-only snapshot)', async () => {
    await service(observed({ explain: true })).owner({ period: 'last30' }, undefined, new Date());
    expect(plans.length).toBe(6);
    expect(plans.join('\n')).not.toMatch(/LockRows|ModifyTable/);
  });
});
