/**
 * F21 owner cancellation live verification on the ISOLATED database restaurant_test (never restaurant_dev).
 * F21 D3 was human-approved 2026-12-25; it needs no migration.
 *
 * Data safety: connectIsolated() refuses anything but restaurant_app @ restaurant_test. Orders are inserted directly in
 * PENDING on the shared inactive fixture table 8999 "zz-f12-fixture" against the shared "zz-f12-fixture dish" (both
 * created by the F12 suite or here, outside the F06 suite's 9000-9999 range). Ingredients carry the per-run prefix
 * "zz-f21-<run id>". Accepted orders receive append-only STOCK_OUT movements, so - like F12 - afterAll deletes only the
 * run's orders without movements (items and requirements first, strictly by tracked id and fixture table), archives
 * the run's ingredients through IngredientsService and keeps the rest. No other row or permission is touched.
 */
import { randomBytes } from 'node:crypto';
import { ConflictException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { IngredientsService } from '../../src/ingredients/ingredients.service.js';
import { KitchenService } from '../../src/kitchen/kitchen.service.js';
import { MenuService } from '../../src/menu/menu.service.js';
import { OrderCancelService } from '../../src/orders/order-cancel.service.js';
import { OrderViewsService } from '../../src/orders/order-views.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import {
  archiveThroughService,
  assertNoUntrackedRunIngredients,
  assertRetainedArchivedWithoutOpenAlerts,
  type CleanupStep,
  connectIsolated,
  type OwnedIngredient,
  ownedIngredients,
  runCleanup,
} from './isolated-db.ts';

const RUN = `zz-f21-${randomBytes(4).toString('hex')}`;
const FIXTURE = 'zz-f12-fixture';
const FIXTURE_TABLE_NUMBER = 8999;
const REQUIRED = '10.000';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('F21 owner cancellation (restaurant_app @ restaurant_test, throw-away orders)', () => {
  let prisma: PrismaClient;
  let connected: PrismaClient | undefined;
  let cancellation: OrderCancelService;
  let kitchen: KitchenService;
  let ingredients: IngredientsService;
  let owner = '';
  let otherOwner = '';
  let cook = '';
  let actor: AuthenticatedStaff | undefined;
  let tableId = '';
  let dishId = '';
  const runOrders: string[] = [];
  const created: string[] = [];
  const audit: string[] = [];

  async function ingredient(): Promise<string> {
    const name = `${RUN} flour ${String(created.length + 1)}`;
    const id = (
      await prisma.ingredient.create({
        data: { name, nameKey: name, unit: 'G', stockQuantity: '1000', minimumStock: '0' },
        select: { id: true },
      })
    ).id;
    created.push(id);
    return id;
  }

  async function pendingOrder(ingredientId: string) {
    const order = await prisma.order.create({
      data: {
        tableId,
        trackingTokenHash: randomBytes(32).toString('hex'),
        subtotal: '100.00',
        items: {
          create: [{ menuItemId: dishId, nameSnapshot: `${RUN} Pizza`, unitPriceSnapshot: '100.00', quantity: 1 }],
        },
        requirements: { create: [{ ingredientId, requiredQuantity: REQUIRED }] },
      },
      select: { id: true, orderNumber: true },
    });
    runOrders.push(order.id);
    return order;
  }

  const state = (id: string) =>
    prisma.order.findUniqueOrThrow({
      where: { id },
      select: {
        status: true,
        version: true,
        acceptedAt: true,
        inventoryDeductedAt: true,
        cancelledById: true,
        cancelledAt: true,
        cancelReason: true,
        paymentStatus: true,
        updatedAt: true,
      },
    });
  const stock = async (id: string) =>
    (await prisma.ingredient.findUniqueOrThrow({ where: { id }, select: { stockQuantity: true } })).stockQuantity.toFixed(
      3,
    );
  const movements = (orderId: string) =>
    prisma.inventoryMovement.findMany({ where: { orderId }, select: { type: true, quantityDelta: true } });
  const snapshots = async (orderId: string) =>
    JSON.stringify([
      await prisma.orderItem.findMany({ where: { orderId }, orderBy: { id: 'asc' } }),
      await prisma.orderIngredientRequirement.findMany({ where: { orderId }, orderBy: { ingredientId: 'asc' } }),
    ]);
  const payments = (orderId: string) => prisma.payment.count({ where: { orderId } });
  const successes = (prefix: string) => audit.filter((l) => l.startsWith(prefix)).length;

  /** Scenario A expectations: cancelled once, stock unchanged, no movement, no payment. */
  async function expectCancelled(orderId: string, ingredientId: string, items: string) {
    expect(await state(orderId)).toMatchObject({
      status: 'CANCELLED',
      version: 1,
      acceptedAt: null,
      inventoryDeductedAt: null,
      paymentStatus: 'UNPAID',
    });
    expect(await stock(ingredientId)).toBe('1000.000');
    expect(await movements(orderId)).toEqual([]);
    expect(await payments(orderId)).toBe(0);
    expect(await snapshots(orderId)).toBe(items);
  }

  /** Scenario B expectations: accepted once, deducted exactly once by the snapshot, no payment, not cancelled. */
  async function expectAccepted(orderId: string, ingredientId: string, items: string) {
    expect(await state(orderId)).toMatchObject({
      status: 'PREPARING',
      version: 1,
      cancelledAt: null,
      cancelledById: null,
      cancelReason: null,
      paymentStatus: 'UNPAID',
    });
    expect(await stock(ingredientId)).toBe('990.000');
    const rows = await movements(orderId);
    expect(rows.map((m) => [m.type, m.quantityDelta.toFixed(3)])).toEqual([['STOCK_OUT', '-10.000']]);
    expect(await payments(orderId)).toBe(0);
    expect(await snapshots(orderId)).toBe(items);
  }

  beforeAll(async () => {
    prisma = await connectIsolated();
    connected = prisma;
    const db = prisma as unknown as PrismaService;
    cancellation = new OrderCancelService(db, new OrderViewsService(db));
    kitchen = new KitchenService(db);
    ingredients = new IngredientsService(db);
    const users = await prisma.user.findMany({
      select: { id: true, fullName: true },
      orderBy: { createdAt: 'asc' },
      take: 3,
    });
    const [first, second, third] = users;
    // The services receive actor ids; the OWNER / KITCHEN_STAFF roles themselves are enforced by RolesGuard (e2e).
    if (!first || !second || !third) throw new Error('Refusing to run: restaurant_test needs three users as actors.');
    owner = first.id;
    otherOwner = second.id;
    cook = third.id;
    actor = { id: first.id, fullName: first.fullName, email: 'f21@example.test', role: 'OWNER', sessionId: 'n/a' };

    const table =
      (await prisma.restaurantTable.findFirst({
        where: { number: FIXTURE_TABLE_NUMBER },
        select: { id: true, label: true },
      })) ??
      (await prisma.restaurantTable.create({
        data: { number: FIXTURE_TABLE_NUMBER, label: FIXTURE, isActive: false, orderingTokenHash: null },
        select: { id: true, label: true },
      }));
    if (table.label !== FIXTURE) {
      throw new Error(`Refusing to run: table ${String(FIXTURE_TABLE_NUMBER)} on restaurant_test is not the fixture.`);
    }
    tableId = table.id;

    const dish = await prisma.menuItem.findFirst({ where: { name: `${FIXTURE} dish` }, select: { id: true } });
    if (dish) dishId = dish.id;
    else {
      const menu = new MenuService(db);
      const category =
        (await prisma.menuCategory.findFirst({ where: { name: FIXTURE }, select: { id: true } })) ??
        (await menu.createCategory({ name: FIXTURE }, actor));
      dishId = (await menu.createItem({ name: `${FIXTURE} dish`, categoryId: category.id, price: '100' }, actor)).id;
    }
  }, 60_000);

  beforeEach(() => {
    audit.length = 0;
    vi.spyOn(Logger.prototype, 'log').mockImplementation((m: unknown) => {
      audit.push(String(m));
    });
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterAll(async () => {
    let deletable: string[] = [];
    let owned: OwnedIngredient[] = [];
    const steps: CleanupStep[] =
      connected === undefined
        ? []
        : [
            {
              name: 'order ownership',
              run: async () => {
                const orders = await prisma.order.findMany({
                  where: { id: { in: runOrders } },
                  select: { id: true, tableId: true, items: { select: { nameSnapshot: true } } },
                });
                const foreign = orders.filter(
                  (o) => o.tableId !== tableId || o.items.some((i) => !i.nameSnapshot.startsWith(`${RUN} `)),
                );
                if (foreign.length > 0) {
                  throw new Error(`Refusing to clean up: ${String(foreign.length)} tracked order(s) are foreign.`);
                }
                const withMovements = new Set(
                  (
                    await prisma.inventoryMovement.findMany({
                      where: { orderId: { in: runOrders } },
                      select: { orderId: true },
                      distinct: ['orderId'],
                    })
                  ).map((m) => m.orderId),
                );
                deletable = orders.map((o) => o.id).filter((id) => !withMovements.has(id));
              },
            },
            {
              name: 'order requirements',
              after: ['order ownership'],
              run: async () => {
                await prisma.orderIngredientRequirement.deleteMany({ where: { orderId: { in: deletable } } });
              },
            },
            {
              name: 'order items',
              after: ['order ownership'],
              run: async () => {
                await prisma.orderItem.deleteMany({ where: { orderId: { in: deletable } } });
              },
            },
            {
              name: 'orders',
              after: ['order requirements', 'order items'],
              run: async () => {
                const { count } = await prisma.order.deleteMany({ where: { id: { in: deletable }, tableId } });
                if (count !== deletable.length) {
                  throw new Error(`Deleted ${String(count)} of ${String(deletable.length)} movement-free orders.`);
                }
              },
            },
            {
              name: 'ingredient ownership',
              run: async () => {
                owned = await ownedIngredients(prisma, created, RUN);
              },
            },
            {
              name: 'archive ingredients',
              after: ['ingredient ownership'],
              run: () => archiveThroughService(ingredients, owned, actor),
            },
            {
              name: 'verify cleanup',
              after: ['archive ingredients'],
              run: async () => {
                await assertNoUntrackedRunIngredients(prisma, RUN, created);
                await assertRetainedArchivedWithoutOpenAlerts(prisma, created);
              },
            },
          ];
    await runCleanup('F21', connected, steps);
  }, 60_000);

  it('PENDING -> CANCELLED: actor, UTC time, normalised reason, version + 1; owner detail shows it; audit once', async () => {
    const flour = await ingredient();
    const order = await pendingOrder(flour);
    const items = await snapshots(order.id);
    const before = Date.now();
    const result = await cancellation.cancel(order.id, { reason: '  Customer   left ' }, owner, 'f21-live');
    expect(result.replayed).toBe(false);
    expect(result.order).toMatchObject({ id: order.id, status: 'CANCELLED', cancelReason: 'Customer left' });
    expect(result.order.timeline.map((t) => t.status)).toEqual(['PENDING', 'CANCELLED']);
    const row = await state(order.id);
    expect(row).toMatchObject({ cancelledById: owner, cancelReason: 'Customer left' });
    // timestamptz: the instant is stored in UTC and read back as the same instant.
    expect(row.cancelledAt?.getTime()).toBeGreaterThanOrEqual(before - 5_000);
    expect(row.cancelledAt?.getTime()).toBeLessThanOrEqual(Date.now() + 5_000);
    await expectCancelled(order.id, flour, items);
    expect(audit).toEqual([`order_cancelled order=${order.id} actor=${owner} [f21-live]`]);
  });

  it('idempotency: same owner + same reason replays unchanged; different reason and another owner get 409', async () => {
    const flour = await ingredient();
    const order = await pendingOrder(flour);
    await cancellation.cancel(order.id, { reason: 'Customer left' }, owner);
    const row = await state(order.id);

    const replay = await cancellation.cancel(order.id, { reason: ' Customer  left' }, owner);
    expect(replay.replayed).toBe(true);
    await expect(cancellation.cancel(order.id, { reason: 'Wrong table' }, owner)).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(cancellation.cancel(order.id, { reason: 'Customer left' }, otherOwner)).rejects.toBeInstanceOf(
      ConflictException,
    );
    // Replays and rejections change nothing: timestamps, actor, reason, version, stock.
    expect(await state(order.id)).toEqual(row);
    expect(await stock(flour)).toBe('1000.000');
    expect(successes('order_cancelled')).toBe(1);
  });

  it('Scenario A (deterministic): cancellation first, then kitchen acceptance -> 409 and nothing deducted', async () => {
    const flour = await ingredient();
    const order = await pendingOrder(flour);
    const items = await snapshots(order.id);
    await cancellation.cancel(order.id, { reason: 'Customer left' }, owner);
    await expect(kitchen.startPreparing(order.id, cook)).rejects.toThrow(/was cancelled and cannot be prepared/);
    await expectCancelled(order.id, flour, items);
    expect(successes('order_cancelled') + successes('kitchen_order_accepted')).toBe(1);
  });

  it('Scenario B (deterministic): kitchen acceptance first, then cancellation -> 409; deducted exactly once', async () => {
    const flour = await ingredient();
    const order = await pendingOrder(flour);
    const items = await snapshots(order.id);
    await kitchen.startPreparing(order.id, cook);
    await expect(cancellation.cancel(order.id, { reason: 'Customer left' }, owner)).rejects.toThrow(
      /already been accepted by the kitchen/,
    );
    await expectAccepted(order.id, flour, items);
    expect(successes('order_cancelled')).toBe(0);
  });

  it('concurrent cancellation and acceptance (10 orders): exactly one transition each, state matches the winner', async () => {
    const outcomes = { cancelled: 0, accepted: 0 };
    for (let i = 0; i < 10; i += 1) {
      const flour = await ingredient();
      const order = await pendingOrder(flour);
      const items = await snapshots(order.id);
      audit.length = 0;
      // Alternate which request is sent first so both interleavings are exercised.
      const cancelCall = () => cancellation.cancel(order.id, { reason: 'Customer left' }, owner);
      const acceptCall = () => kitchen.startPreparing(order.id, cook);
      let cancelPromise: ReturnType<typeof cancelCall>;
      let acceptPromise: ReturnType<typeof acceptCall>;
      if (i % 2 === 0) {
        cancelPromise = cancelCall();
        acceptPromise = acceptCall();
      } else {
        acceptPromise = acceptCall();
        cancelPromise = cancelCall();
      }
      const [cancelResult, acceptResult] = await Promise.allSettled([cancelPromise, acceptPromise]);
      const fulfilled = [cancelResult, acceptResult].filter((r) => r.status === 'fulfilled');
      expect(fulfilled).toHaveLength(1);
      const loser = [cancelResult, acceptResult].find((r) => r.status === 'rejected');
      expect(loser?.status === 'rejected' && loser.reason instanceof ConflictException).toBe(true);
      if (cancelResult.status === 'fulfilled') {
        outcomes.cancelled += 1;
        await expectCancelled(order.id, flour, items);
      } else {
        outcomes.accepted += 1;
        await expectAccepted(order.id, flour, items);
      }
      expect(successes('order_cancelled') + successes('kitchen_order_accepted')).toBe(1);
    }
    expect(outcomes.cancelled + outcomes.accepted).toBe(10);
  }, 60_000);

  it('8 concurrent identical cancellations by one owner: one transition, seven replays, one audit event', async () => {
    const flour = await ingredient();
    const order = await pendingOrder(flour);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => cancellation.cancel(order.id, { reason: 'Customer left' }, owner)),
    );
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect((await state(order.id)).version).toBe(1);
    expect(successes('order_cancelled')).toBe(1);
  });

  it('waits for a held order lock, and returns 503 unchanged when it outlasts lock_timeout', async () => {
    const hold = async (id: string) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const done = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM orders WHERE id = ${id}::uuid FOR UPDATE`;
          locked();
          await gate;
        },
        { timeout: 20_000 },
      );
      await isLocked;
      return async () => {
        release();
        await done;
      };
    };
    const flour = await ingredient();
    const quick = await pendingOrder(flour);
    const releaseQuick = await hold(quick.id);
    const waiting = cancellation.cancel(quick.id, { reason: 'Customer left' }, owner);
    await sleep(500);
    await releaseQuick();
    expect((await waiting).order.status).toBe('CANCELLED');

    const slow = await pendingOrder(flour);
    const releaseSlow = await hold(slow.id);
    const started = Date.now();
    await expect(cancellation.cancel(slow.id, { reason: 'Customer left' }, owner)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(2_500);
    await releaseSlow();
    expect(await state(slow.id)).toMatchObject({ status: 'PENDING', cancelledAt: null, version: 0 });
  });

  it('unknown order 404; database CHECKs back up the cancellation fields', async () => {
    await expect(
      cancellation.cancel('0190a000-0000-7000-8000-0000000000ff', { reason: 'Customer left' }, owner),
    ).rejects.toBeInstanceOf(NotFoundException);
    const flour = await ingredient();
    const order = await pendingOrder(flour);
    await expect(prisma.order.update({ where: { id: order.id }, data: { status: 'CANCELLED' } })).rejects.toThrow(
      /orders_cancelled_state_chk/,
    );
    await expect(
      prisma.order.update({ where: { id: order.id }, data: { cancelledById: owner, cancelReason: 'x' } }),
    ).rejects.toThrow(/orders_cancel_fields_chk/);
    expect((await state(order.id)).status).toBe('PENDING');
  });
});
