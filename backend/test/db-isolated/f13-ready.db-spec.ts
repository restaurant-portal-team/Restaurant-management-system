/**
 * F13 live verification on the ISOLATED database restaurant_test (never restaurant_dev). Run ONLY after separate human
 * approval (Gate 2). F13 needs no migration.
 *
 * Data safety: connectIsolated() refuses anything but restaurant_app @ restaurant_test. Orders are inserted directly in
 * the state each test needs (F12's own suite covers acceptance), on the shared inactive F12 fixture table 8999 and the
 * shared "zz-f12-fixture dish". markReady writes no inventory movements, so afterAll deletes every order of this run and
 * its requirements/items, then the run's ingredient; only the reused F12 fixtures remain.
 */
import { randomBytes } from 'node:crypto';
import { ConflictException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { KitchenService } from '../../src/kitchen/kitchen.service.js';
import { MenuService } from '../../src/menu/menu.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { connectIsolated } from './isolated-db.ts';

const RUN = `zz-f13-${randomBytes(4).toString('hex')}`;
const FIXTURE = 'zz-f12-fixture';
const FIXTURE_TABLE_NUMBER = 8999;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('F13 mark ready (restaurant_app @ restaurant_test, throw-away orders)', () => {
  let prisma: PrismaClient;
  let kitchen: KitchenService;
  let cook = '';
  let otherCook = '';
  let tableId = '';
  let dishId = '';
  let ingredientId = '';
  const runOrders: string[] = [];

  async function addOrder(status: 'PENDING' | 'PREPARING' | 'CANCELLED', acceptedAt = new Date()) {
    const order = await prisma.order.create({
      data: {
        tableId,
        trackingTokenHash: randomBytes(32).toString('hex'),
        subtotal: '100.00',
        status,
        ...(status === 'PREPARING' ? { acceptedById: cook, acceptedAt, inventoryDeductedAt: acceptedAt } : {}),
        ...(status === 'CANCELLED' ? { cancelledAt: new Date() } : {}),
        items: {
          create: [{ menuItemId: dishId, nameSnapshot: `${RUN} Pizza`, unitPriceSnapshot: '100.00', quantity: 1 }],
        },
        requirements: { create: [{ ingredientId, requiredQuantity: '10' }] },
      },
      select: { id: true, orderNumber: true },
    });
    runOrders.push(order.id);
    return order;
  }

  const state = (id: string) =>
    prisma.order.findUniqueOrThrow({
      where: { id },
      select: { status: true, readyById: true, readyAt: true, acceptedById: true, version: true },
    });
  const stock = () =>
    prisma.ingredient.findUniqueOrThrow({
      where: { id: ingredientId },
      select: { stockQuantity: true, stockVersion: true },
    });

  beforeAll(async () => {
    prisma = await connectIsolated();
    const db = prisma as unknown as PrismaService;
    kitchen = new KitchenService(db);
    const users = await prisma.user.findMany({
      select: { id: true, fullName: true },
      orderBy: { createdAt: 'asc' },
      take: 2,
    });
    const [first, second] = users;
    if (!first) throw new Error('Refusing to run: restaurant_test has no user to use as actor.');
    cook = first.id;
    otherCook = second?.id ?? '';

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
      const owner: AuthenticatedStaff = {
        id: first.id,
        fullName: first.fullName,
        email: 'f13@example.test',
        role: 'OWNER',
        sessionId: 'n/a',
      };
      const menu = new MenuService(db);
      const category =
        (await prisma.menuCategory.findFirst({ where: { name: FIXTURE }, select: { id: true } })) ??
        (await menu.createCategory({ name: FIXTURE }, owner));
      dishId = (await menu.createItem({ name: `${FIXTURE} dish`, categoryId: category.id, price: '100' }, owner)).id;
    }

    const name = `${RUN} flour`;
    ingredientId = (
      await prisma.ingredient.create({
        data: { name, nameKey: name, unit: 'G', stockQuantity: '500', minimumStock: '0' },
        select: { id: true },
      })
    ).id;
  }, 60_000);

  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterAll(async () => {
    await prisma.orderIngredientRequirement.deleteMany({ where: { orderId: { in: runOrders } } });
    await prisma.orderItem.deleteMany({ where: { orderId: { in: runOrders } } });
    await prisma.order.deleteMany({ where: { id: { in: runOrders } } });
    // DELETE on ingredients may be revoked later (S-F07-1): fall back to archiving, as the other suites do.
    if (ingredientId !== '') {
      await prisma.ingredient
        .delete({ where: { id: ingredientId } })
        .catch(() => prisma.ingredient.update({ where: { id: ingredientId }, data: { isArchived: true } }));
    }
    await prisma.$disconnect();
  }, 60_000);

  it('PREPARING -> READY records the actor and time; stock and movements are unchanged; retry replays', async () => {
    const order = await addOrder('PREPARING');
    const before = await stock();
    const movements = await prisma.inventoryMovement.count();
    const result = await kitchen.markReady(order.id, cook, 'f13-live');
    expect(result).toMatchObject({ replayed: false, order: { status: 'READY', orderNumber: order.orderNumber } });
    expect(JSON.stringify(result)).not.toMatch(/price|subtotal|hash|ById/i);
    const row = await state(order.id);
    expect(row).toMatchObject({ status: 'READY', readyById: cook, acceptedById: cook, version: 1 });

    const retry = await kitchen.markReady(order.id, cook);
    expect(retry.replayed).toBe(true);
    expect((await state(order.id)).readyAt?.getTime()).toBe(row.readyAt?.getTime());
    const after = await stock();
    expect(after.stockQuantity.toFixed(3)).toBe(before.stockQuantity.toFixed(3));
    expect(after.stockVersion).toBe(before.stockVersion);
    expect(await prisma.inventoryMovement.count()).toBe(movements);
  });

  it('8 concurrent calls change the order exactly once', async () => {
    const order = await addOrder('PREPARING');
    const actors = otherCook === '' ? [cook] : [cook, otherCook];
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => kitchen.markReady(order.id, actors[i % actors.length] ?? '')),
    );
    expect(results.filter((r) => r.status === 'fulfilled' && !r.value.replayed)).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(ConflictException);
    expect((await state(order.id)).version).toBe(1);
  });

  it('illegal transitions are rejected and change nothing', async () => {
    const pending = await addOrder('PENDING');
    const cancelled = await addOrder('CANCELLED');
    await expect(kitchen.markReady(pending.id, cook)).rejects.toThrow(/has not been started yet/);
    await expect(kitchen.markReady(cancelled.id, cook)).rejects.toThrow(/was cancelled/);
    expect(await state(pending.id)).toMatchObject({ status: 'PENDING', readyAt: null, version: 0 });
    expect(await state(cancelled.id)).toMatchObject({ status: 'CANCELLED', readyAt: null, version: 0 });
    await expect(kitchen.markReady('0190a000-0000-7000-8000-0000000000ff', cook)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('lists: PREPARING by acceptance time, then the order moves to READY', async () => {
    const late = await addOrder('PREPARING', new Date('2020-01-01T10:05:00Z'));
    const early = await addOrder('PREPARING', new Date('2020-01-01T10:00:00Z'));
    const ids = async (status: 'PENDING' | 'PREPARING' | 'READY') =>
      (await kitchen.queue(status)).orders.map((o) => o.id);
    const preparing = await ids('PREPARING');
    expect(preparing.indexOf(early.id)).toBeGreaterThanOrEqual(0);
    expect(preparing.indexOf(early.id)).toBeLessThan(preparing.indexOf(late.id));
    await kitchen.markReady(early.id, cook);
    expect(await ids('PREPARING')).not.toContain(early.id);
    expect(await ids('READY')).toContain(early.id);
    expect(await ids('PENDING')).not.toContain(early.id);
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
    const quick = await addOrder('PREPARING');
    const releaseQuick = await hold(quick.id);
    const waiting = kitchen.markReady(quick.id, cook);
    await sleep(500);
    await releaseQuick();
    expect((await waiting).order.status).toBe('READY');

    const slow = await addOrder('PREPARING');
    const releaseSlow = await hold(slow.id);
    await expect(kitchen.markReady(slow.id, cook)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await releaseSlow();
    expect((await state(slow.id)).status).toBe('PREPARING');
  });

  it('database CHECKs back up the rules: no READY without readyAt, no readyAt without an actor', async () => {
    const order = await addOrder('PREPARING');
    await expect(prisma.order.update({ where: { id: order.id }, data: { status: 'READY' } })).rejects.toThrow(
      /orders_ready_state_chk/,
    );
    await expect(prisma.order.update({ where: { id: order.id }, data: { readyAt: new Date() } })).rejects.toThrow(
      /orders_ready_pair_chk/,
    );
    expect((await state(order.id)).status).toBe('PREPARING');
  });
});
