/**
 * F11 live verification on the ISOLATED database restaurant_test (never restaurant_dev). Run ONLY after separate human
 * approval (Gate 2). F11 needs no migration.
 *
 * Data safety: connectIsolated() refuses anything but restaurant_app @ restaurant_test. Every row this suite creates is
 * tagged with the per-run prefix "zz-f11-<run id>" (table labels, category/dish/ingredient names) and is DELETED in
 * afterAll (orders -> items/requirements first). Helper ingredients are created directly (no inventory movements), so
 * they can be deleted.
 */
import { randomBytes } from 'node:crypto';
import { ConflictException, HttpException, Logger, NotFoundException } from '@nestjs/common';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { MenuService } from '../../src/menu/menu.service.js';
import { MAX_CATEGORIES } from '../../src/menu/menu.types.js';
import type { PlaceOrderDto } from '../../src/orders/dto/order.dto.js';
import { OrdersService } from '../../src/orders/orders.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { RecipesService } from '../../src/recipes/recipes.service.js';
import { generateOrderingToken } from '../../src/tables/ordering-token.js';
import { connectIsolated } from './isolated-db.ts';

const RUN = `zz-f11-${randomBytes(4).toString('hex')}`;
const newToken = (): string => randomBytes(32).toString('base64url');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('F11 orders (restaurant_app @ restaurant_test, committed throw-away rows)', () => {
  let prisma: PrismaClient;
  let orders: OrdersService;
  let menu: MenuService;
  let owner: AuthenticatedStaff;
  let categoryId: string;
  const ing = { cheese: '', chicken: '' };
  const dish = { pizza: '', karahi: '' };

  async function table(): Promise<{ id: string; token: string }> {
    const { token, tokenHash } = generateOrderingToken();
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const number = 9000 + Math.floor(Math.random() * 999);
      if ((await prisma.restaurantTable.count({ where: { number } })) > 0) continue;
      const row = await prisma.restaurantTable.create({
        data: { number, label: RUN, orderingTokenHash: tokenHash, orderingTokenRotatedAt: new Date() },
        select: { id: true },
      });
      return { id: row.id, token };
    }
    throw new Error('Refusing to run: no free table number in 9000-9998 on restaurant_test.');
  }

  async function availableDish(
    label: string,
    price: string,
    lines: { ingredientId: string; quantityPerDish: string }[],
  ) {
    const id = (await menu.createItem({ name: `${RUN} ${label}`, categoryId, price }, owner)).id;
    await new RecipesService(prisma as unknown as PrismaService).replaceRecipe(id, { lines }, owner);
    await menu.updateItem(id, { isAvailable: true }, owner);
    return id;
  }

  const order = (tableToken: string, items: PlaceOrderDto['items'], trackingToken = newToken()): PlaceOrderDto => ({
    tableToken,
    trackingToken,
    items,
  });

  /** Holds a row change uncommitted until release() - lets a concurrent placement queue behind the row lock. */
  function hold(change: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<unknown>) {
    let release!: () => void;
    let changed!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const applied = new Promise<void>((resolve) => (changed = resolve));
    const done = prisma.$transaction(
      async (tx) => {
        await change(tx);
        changed();
        await gate;
      },
      { timeout: 20_000 },
    );
    return { applied, release, done };
  }

  beforeAll(async () => {
    prisma = await connectIsolated();
    const db = prisma as unknown as PrismaService;
    orders = new OrdersService(db);
    menu = new MenuService(db);
    const user = await prisma.user.findFirst({ select: { id: true, fullName: true }, orderBy: { createdAt: 'asc' } });
    if (!user) throw new Error('Refusing to run: restaurant_test has no user to use as actor.');
    owner = { id: user.id, fullName: user.fullName, email: 'f11@example.test', role: 'OWNER', sessionId: 'n/a' };
    if ((await prisma.menuCategory.count()) >= MAX_CATEGORIES) {
      throw new Error('Refusing to run: restaurant_test has no room for a menu category.');
    }
    categoryId = (await menu.createCategory({ name: `${RUN} Orders` }, owner)).id;
    for (const key of ['cheese', 'chicken'] as const) {
      const name = `${RUN} ${key}`;
      ing[key] = (
        await prisma.ingredient.create({
          data: { name, nameKey: name, unit: 'G', stockQuantity: '5000', minimumStock: '0' },
          select: { id: true },
        })
      ).id;
    }
    dish.pizza = await availableDish('Pizza', '1200.50', [
      { ingredientId: ing.cheese, quantityPerDish: '150' },
      { ingredientId: ing.chicken, quantityPerDish: '100.5' },
    ]);
    dish.karahi = await availableDish('Karahi', '1800', [{ ingredientId: ing.chicken, quantityPerDish: '250' }]);
  }, 60_000);

  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterAll(async () => {
    const tables = await prisma.restaurantTable.findMany({ where: { label: RUN }, select: { id: true } });
    const tableIds = tables.map((t) => t.id);
    const orderIds = (await prisma.order.findMany({ where: { tableId: { in: tableIds } }, select: { id: true } })).map(
      (o) => o.id,
    );
    await prisma.orderIngredientRequirement.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    const items = await prisma.menuItem.findMany({ where: { name: { startsWith: RUN } }, select: { id: true } });
    await prisma.recipeIngredient.deleteMany({ where: { menuItemId: { in: items.map((i) => i.id) } } });
    await prisma.menuItem.deleteMany({ where: { name: { startsWith: RUN } } });
    await prisma.menuCategory.deleteMany({ where: { name: { startsWith: RUN } } });
    await prisma.ingredient.deleteMany({ where: { name: { startsWith: RUN } } });
    await prisma.restaurantTable.deleteMany({ where: { id: { in: tableIds } } });
    await prisma.$disconnect();
  }, 60_000);

  it('persists a PENDING/UNPAID order with exact snapshots and requirements; stock and movements unchanged (D4)', async () => {
    const t = await table();
    const stockBefore = await prisma.ingredient.findMany({
      where: { id: { in: [ing.cheese, ing.chicken] } },
      select: { id: true, stockQuantity: true, stockVersion: true },
      orderBy: { id: 'asc' },
    });
    const movementsBefore = await prisma.inventoryMovement.count({
      where: { ingredientId: { in: [ing.cheese, ing.chicken] } },
    });
    const result = await orders.placeOrder(
      order(t.token, [
        { menuItemId: dish.pizza, quantity: 3, instructions: 'کم مرچ' },
        { menuItemId: dish.karahi, quantity: 2 },
      ]),
    );
    expect(result.order.subtotal).toBe('7201.50');
    const stored = await prisma.order.findFirstOrThrow({
      where: { tableId: t.id },
      select: {
        id: true,
        status: true,
        paymentStatus: true,
        subtotal: true,
        inventoryDeductedAt: true,
        acceptedAt: true,
        items: { select: { nameSnapshot: true, unitPriceSnapshot: true, quantity: true, instructions: true } },
        requirements: { select: { ingredientId: true, requiredQuantity: true } },
      },
    });
    expect(stored).toMatchObject({
      status: 'PENDING',
      paymentStatus: 'UNPAID',
      inventoryDeductedAt: null,
      acceptedAt: null,
    });
    expect(stored.subtotal.toFixed(2)).toBe('7201.50');
    expect(
      stored.items.map((i) => [i.nameSnapshot, i.unitPriceSnapshot.toFixed(2), i.quantity, i.instructions]).sort(),
    ).toEqual([
      [`${RUN} Karahi`, '1800.00', 2, null],
      [`${RUN} Pizza`, '1200.50', 3, 'کم مرچ'],
    ]);
    const req = Object.fromEntries(stored.requirements.map((r) => [r.ingredientId, r.requiredQuantity.toFixed(3)]));
    expect(req).toEqual({ [ing.cheese]: '450.000', [ing.chicken]: '801.500' });

    expect(
      await prisma.ingredient.findMany({
        where: { id: { in: [ing.cheese, ing.chicken] } },
        select: { id: true, stockQuantity: true, stockVersion: true },
        orderBy: { id: 'asc' },
      }),
    ).toEqual(stockBefore);
    expect(await prisma.inventoryMovement.count({ where: { ingredientId: { in: [ing.cheese, ing.chicken] } } })).toBe(
      movementsBefore,
    );
    expect(await prisma.inventoryMovement.count({ where: { orderId: stored.id } })).toBe(0);

    // Snapshots are immutable: a later price/recipe change does not alter the stored order.
    await menu.updateItem(dish.karahi, { price: '1999.99' }, owner);
    const again = await prisma.orderItem.findFirstOrThrow({
      where: { orderId: stored.id, menuItemId: dish.karahi },
      select: { unitPriceSnapshot: true },
    });
    expect(again.unitPriceSnapshot.toFixed(2)).toBe('1800.00');
    await menu.updateItem(dish.karahi, { price: '1800' }, owner);
  });

  it('D5: 6 concurrent submissions with one tracking token create exactly one order', async () => {
    const t = await table();
    const body = order(t.token, [{ menuItemId: dish.pizza, quantity: 1 }]);
    const results = await Promise.all(Array.from({ length: 6 }, () => orders.placeOrder(body)));
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(new Set(results.map((r) => r.order.orderNumber)).size).toBe(1);
    expect(await prisma.order.count({ where: { tableId: t.id } })).toBe(1);
    expect(await prisma.orderItem.count({ where: { order: { tableId: t.id } } })).toBe(1);
  });

  it('a table deactivated while the order waits on its row is refused (404) and nothing is written', async () => {
    const t = await table();
    const h = hold((tx) => tx.restaurantTable.update({ where: { id: t.id }, data: { isActive: false } }));
    await h.applied;
    const placing = orders
      .placeOrder(order(t.token, [{ menuItemId: dish.pizza, quantity: 1 }]))
      .catch((e: unknown) => e);
    await sleep(400);
    h.release();
    await h.done;
    expect(await placing).toBeInstanceOf(NotFoundException);
    expect(await prisma.order.count({ where: { tableId: t.id } })).toBe(0);
  });

  it('an ordering link rotated while the order waits is refused (404)', async () => {
    const t = await table();
    const h = hold((tx) =>
      tx.restaurantTable.update({
        where: { id: t.id },
        data: { orderingTokenHash: generateOrderingToken().tokenHash, orderingTokenRotatedAt: new Date() },
      }),
    );
    await h.applied;
    const placing = orders
      .placeOrder(order(t.token, [{ menuItemId: dish.pizza, quantity: 1 }]))
      .catch((e: unknown) => e);
    await sleep(400);
    h.release();
    await h.done;
    expect(await placing).toBeInstanceOf(NotFoundException);
    expect(await prisma.order.count({ where: { tableId: t.id } })).toBe(0);
  });

  it('a dish taken off the menu while the order waits on its row is refused (409) and rolled back', async () => {
    const t = await table();
    const h = hold((tx) => tx.menuItem.update({ where: { id: dish.karahi }, data: { isAvailable: false } }));
    await h.applied;
    const placing = orders
      .placeOrder(
        order(t.token, [
          { menuItemId: dish.pizza, quantity: 1 },
          { menuItemId: dish.karahi, quantity: 1 },
        ]),
      )
      .catch((e: unknown) => e);
    await sleep(400);
    h.release();
    await h.done;
    expect(await placing).toBeInstanceOf(ConflictException);
    expect(await prisma.order.count({ where: { tableId: t.id } })).toBe(0);
    await prisma.menuItem.update({ where: { id: dish.karahi }, data: { isAvailable: true } });
  });

  it('D6: 12 concurrent orders on one table produce exactly 10 PENDING orders and two 429s', async () => {
    const t = await table();
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        orders.placeOrder(order(t.token, [{ menuItemId: dish.pizza, quantity: 1 }])).then(
          () => 'ok',
          (e: unknown) => (e instanceof HttpException ? e.getStatus() : e),
        ),
      ),
    );
    expect(results.filter((r) => r === 'ok')).toHaveLength(10);
    expect(results.filter((r) => r === 429)).toHaveLength(2);
    expect(await prisma.order.count({ where: { tableId: t.id, status: 'PENDING' } })).toBe(10);
  }, 60_000);

  it('database backstops: unknown table FK, quantity CHECK and duplicate tracking hash are rejected', async () => {
    const t = await table();
    const placed = await orders.placeOrder(order(t.token, [{ menuItemId: dish.pizza, quantity: 1 }]));
    const row = await prisma.order.findFirstOrThrow({
      where: { tableId: t.id, orderNumber: placed.order.orderNumber },
      select: { id: true, trackingTokenHash: true },
    });
    await expect(
      prisma.order.create({
        data: { tableId: '0190b000-0000-7000-8000-00000000ffff', trackingTokenHash: 'a'.repeat(64), subtotal: '1.00' },
      }),
    ).rejects.toThrow();
    await expect(
      prisma.order.create({ data: { tableId: t.id, trackingTokenHash: row.trackingTokenHash, subtotal: '1.00' } }),
    ).rejects.toThrow();
    await expect(
      prisma.orderItem.create({
        data: { orderId: row.id, menuItemId: dish.pizza, nameSnapshot: 'x', unitPriceSnapshot: '1.00', quantity: 0 },
      }),
    ).rejects.toThrow();
    expect(await prisma.orderItem.count({ where: { orderId: row.id } })).toBe(1);
  });
});
