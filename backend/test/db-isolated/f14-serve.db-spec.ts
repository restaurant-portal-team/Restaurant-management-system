/**
 * F14 live verification on the ISOLATED database restaurant_test (never restaurant_dev). Run ONLY after separate human
 * approval (Gate 2). F14 needs no migration.
 *
 * Data safety: connectIsolated() refuses anything but restaurant_app @ restaurant_test. Orders are inserted directly in
 * the state each test needs, on the shared inactive fixture table 8999 and the shared "zz-f12-fixture dish". markServed
 * writes the order row only, so afterAll deletes - strictly by the ids this run created - its orders with their items
 * and requirements, then its one ingredient. No existing row, movement or permission is touched.
 */
import { randomBytes } from 'node:crypto';
import { ConflictException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { MenuService } from '../../src/menu/menu.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { WaiterService } from '../../src/waiter/waiter.service.js';
import { connectIsolated } from './isolated-db.ts';

const RUN = `zz-f14-${randomBytes(4).toString('hex')}`;
const FIXTURE = 'zz-f12-fixture';
const FIXTURE_TABLE_NUMBER = 8999;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('F14 mark served (restaurant_app @ restaurant_test, throw-away orders)', () => {
  let prisma: PrismaClient;
  let service: WaiterService;
  let waiter = '';
  let otherWaiter = '';
  let tableId = '';
  let dishId = '';
  let ingredientId = '';
  const runOrders: string[] = [];
  const audit: string[] = [];

  type Status = 'PENDING' | 'PREPARING' | 'READY' | 'CANCELLED';
  async function addOrder(status: Status, readyAt = new Date()) {
    const accepted = status === 'PREPARING' || status === 'READY';
    const order = await prisma.order.create({
      data: {
        tableId,
        trackingTokenHash: randomBytes(32).toString('hex'),
        subtotal: '100.00',
        status,
        ...(accepted ? { acceptedById: waiter, acceptedAt: readyAt, inventoryDeductedAt: readyAt } : {}),
        ...(status === 'READY' ? { readyById: waiter, readyAt } : {}),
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
      select: { status: true, servedById: true, servedAt: true, version: true, paymentStatus: true, subtotal: true },
    });
  /** Everything F14 must never change for one order: stock, stock version, movements, items, requirements, payments. */
  const protectedState = async (id: string) =>
    JSON.stringify(
      [
        await prisma.ingredient.findUniqueOrThrow({
          where: { id: ingredientId },
          select: { stockQuantity: true, stockVersion: true },
        }),
        await prisma.inventoryMovement.count(),
        await prisma.payment.count(),
        await prisma.orderItem.findMany({ where: { orderId: id } }),
        await prisma.orderIngredientRequirement.findMany({ where: { orderId: id } }),
        await prisma.order.findUniqueOrThrow({
          where: { id },
          select: { paymentStatus: true, subtotal: true, acceptedAt: true, readyAt: true, readyById: true },
        }),
      ],
      (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
    );

  beforeAll(async () => {
    prisma = await connectIsolated();
    const db = prisma as unknown as PrismaService;
    service = new WaiterService(db);
    const users = await prisma.user.findMany({
      select: { id: true, fullName: true },
      orderBy: { createdAt: 'asc' },
      take: 2,
    });
    const [first, second] = users;
    if (!first) throw new Error('Refusing to run: restaurant_test has no user to use as actor.');
    // The service receives an actor id; the WAITER role itself is enforced by RolesGuard (e2e). Any two users do.
    if (!second) throw new Error('Refusing to run: restaurant_test needs two users for the two-waiter tests.');
    waiter = first.id;
    otherWaiter = second.id;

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
        email: 'f14@example.test',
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
    audit.length = 0;
    vi.spyOn(Logger.prototype, 'log').mockImplementation((m: unknown) => {
      audit.push(String(m));
    });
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

  it('READY -> SERVED records the waiter and time once; stock, movements, items and payment are unchanged', async () => {
    const order = await addOrder('READY');
    const before = await protectedState(order.id);
    const result = await service.markServed(order.id, waiter, 'f14-live');
    expect(result).toMatchObject({ replayed: false, order: { status: 'SERVED', orderNumber: order.orderNumber } });
    expect(JSON.stringify(result)).not.toMatch(/price|subtotal|payment|hash|ById/i);
    const row = await state(order.id);
    expect(row).toMatchObject({ status: 'SERVED', servedById: waiter, version: 1, paymentStatus: 'UNPAID' });
    expect(await protectedState(order.id)).toBe(before);

    expect((await service.markServed(order.id, waiter)).replayed).toBe(true);
    await expect(service.markServed(order.id, otherWaiter)).rejects.toBeInstanceOf(ConflictException);
    expect(await state(order.id)).toEqual(row);
    expect(audit.filter((l) => l.startsWith('waiter_order_served'))).toHaveLength(1);
  });

  it('8 concurrent requests by the SAME waiter: one transition, seven replays', async () => {
    const order = await addOrder('READY');
    const before = await protectedState(order.id);
    const results = await Promise.all(Array.from({ length: 8 }, () => service.markServed(order.id, waiter)));
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await state(order.id)).toMatchObject({ status: 'SERVED', servedById: waiter, version: 1 });
    expect(await protectedState(order.id)).toBe(before);
    expect(audit.filter((l) => l.startsWith('waiter_order_served'))).toHaveLength(1);
  });

  it('8 concurrent requests by TWO waiters: one transition, the winner replays, the other gets 409', async () => {
    const order = await addOrder('READY');
    const actors = Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? waiter : otherWaiter));
    const results = await Promise.allSettled(actors.map((actor) => service.markServed(order.id, actor)));
    expect(results.filter((r) => r.status === 'fulfilled' && !r.value.replayed)).toHaveLength(1);
    const row = await state(order.id);
    expect(row.version).toBe(1);
    results.forEach((r, i) => {
      if (actors[i] === row.servedById) expect(r.status).toBe('fulfilled');
      else expect(r.status === 'rejected' && r.reason instanceof ConflictException).toBe(true);
    });
    expect(audit.filter((l) => l.startsWith('waiter_order_served'))).toHaveLength(1);
  });

  it('invalid transitions are rejected and change nothing', async () => {
    for (const status of ['PENDING', 'PREPARING', 'CANCELLED'] as const) {
      const order = await addOrder(status);
      await expect(service.markServed(order.id, waiter)).rejects.toBeInstanceOf(ConflictException);
      expect(await state(order.id)).toMatchObject({ status, servedById: null, servedAt: null, version: 0 });
    }
    await expect(service.markServed('0190a000-0000-7000-8000-0000000000ff', waiter)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('ready list: longest waiting first with a stable tie-break; a served order leaves it', async () => {
    const tie = new Date('2020-01-01T10:00:00Z');
    const late = await addOrder('READY', new Date('2020-01-01T10:05:00Z'));
    const a = await addOrder('READY', tie);
    const b = await addOrder('READY', tie);
    const mine = async () =>
      (await service.readyOrders()).orders
        .map((o) => o.orderNumber)
        .filter((n) => [a, b, late].some((o) => o.orderNumber === n));
    expect(await mine()).toEqual([a.orderNumber, b.orderNumber, late.orderNumber]);
    await service.markServed(a.id, waiter);
    expect(await mine()).toEqual([b.orderNumber, late.orderNumber]);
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
    const quick = await addOrder('READY');
    const releaseQuick = await hold(quick.id);
    const waiting = service.markServed(quick.id, waiter);
    await sleep(500);
    await releaseQuick();
    expect((await waiting).order.status).toBe('SERVED');

    const slow = await addOrder('READY');
    const releaseSlow = await hold(slow.id);
    const started = Date.now();
    await expect(service.markServed(slow.id, waiter)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(Date.now() - started).toBeGreaterThanOrEqual(2_500);
    await releaseSlow();
    expect(await state(slow.id)).toMatchObject({ status: 'READY', servedById: null, version: 0 });
  });

  it('database CHECKs back up the rules: no SERVED without servedAt, no servedAt without an actor', async () => {
    const order = await addOrder('READY');
    await expect(prisma.order.update({ where: { id: order.id }, data: { status: 'SERVED' } })).rejects.toThrow(
      /orders_served_state_chk/,
    );
    await expect(prisma.order.update({ where: { id: order.id }, data: { servedAt: new Date() } })).rejects.toThrow(
      /orders_served_pair_chk/,
    );
    expect((await state(order.id)).status).toBe('READY');
  });
});
