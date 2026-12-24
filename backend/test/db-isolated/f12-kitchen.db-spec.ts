/**
 * F12 live verification on the ISOLATED database restaurant_test (never restaurant_dev). Run ONLY after separate human
 * approval (Gate 2). F12 needs no migration.
 *
 * Data safety: connectIsolated() refuses anything but restaurant_app @ restaurant_test. Rows this suite creates carry the
 * per-run prefix "zz-f12-<run id>" (table label, ingredient names). inventory_movements is append-only for
 * restaurant_app (F08 Gate E1) and its rows reference orders and ingredients, so - like the F08 suite - accepted test
 * orders, their movements and ingredients cannot be deleted: afterAll deletes every order of this run that never received
 * a movement (with its items/requirements), ARCHIVES the run's ingredients and leaves the rest. Orders use ONE shared,
 * inactive fixture table number 8999 "zz-f12-fixture" (outside the F06 suite's 9000-9999 range), created once and reused. Orders
 * are inserted directly (F11 placement is verified by its own suite) against ONE shared fixture dish
 * "zz-f12-fixture dish" (category "zz-f12-fixture", never on the menu), created once and reused, so repeated runs do
 * not consume menu categories.
 * Cleanup (F17 integration, Gate 3): before deleting, afterAll checks that every tracked order is on the fixture table
 * and carries only this run's items, and that every tracked ingredient carries the run prefix. Order rows are deleted
 * only after their items and requirements were; ingredients are archived through IngredientsService (so an F17 alert,
 * if one ever exists, is resolved); afterAll fails visibly if a run ingredient stays active, keeps an open alert or was
 * not tracked. Independent steps still run after a failure, and the client is always disconnected.
 */
import { randomBytes } from 'node:crypto';
import { ConflictException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { IngredientsService } from '../../src/ingredients/ingredients.service.js';
import { KitchenService } from '../../src/kitchen/kitchen.service.js';
import { MenuService } from '../../src/menu/menu.service.js';
import { MAX_CATEGORIES } from '../../src/menu/menu.types.js';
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

const RUN = `zz-f12-${randomBytes(4).toString('hex')}`;
const FIXTURE = 'zz-f12-fixture';
/** Below the F06 suite's reserved 9000-9999 range. */
const FIXTURE_TABLE_NUMBER = 8999;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('F12 kitchen accept (restaurant_app @ restaurant_test, committed throw-away rows)', () => {
  let prisma: PrismaClient;
  /** Set only once a client really exists, so afterAll can tell a partial beforeAll apart. */
  let connected: PrismaClient | undefined;
  let kitchen: KitchenService;
  let ingredients: IngredientsService;
  /** Owner-role actor for archiving through IngredientsService in afterAll. */
  let archiveActor: AuthenticatedStaff | undefined;
  let cooks: string[];
  let tableId = '';
  let dishId: string;
  const created: string[] = [];
  const runOrders: string[] = [];

  async function ingredient(label: string, stock: string, unit: 'G' | 'PCS' = 'G'): Promise<string> {
    const name = `${RUN} ${label}`;
    const row = await prisma.ingredient.create({
      data: { name, nameKey: name.toLowerCase(), unit, stockQuantity: stock, minimumStock: '0' },
      select: { id: true },
    });
    created.push(row.id);
    return row.id;
  }

  async function pendingOrder(requirements: { ingredientId: string; quantity: string }[], quantity = 1) {
    return prisma.order
      .create({
        data: {
          tableId,
          trackingTokenHash: randomBytes(32).toString('hex'),
          subtotal: '100.00',
          items: {
            create: [
              {
                menuItemId: dishId,
                nameSnapshot: `${RUN} Pizza`,
                unitPriceSnapshot: '100.00',
                quantity,
                instructions: 'کم مرچ <b>x</b>',
              },
            ],
          },
          requirements: {
            create: requirements.map((r) => ({ ingredientId: r.ingredientId, requiredQuantity: r.quantity })),
          },
        },
        select: { id: true, orderNumber: true },
      })
      .then((order) => {
        runOrders.push(order.id);
        return order;
      });
  }

  const stockOf = async (id: string) =>
    prisma.ingredient.findUniqueOrThrow({ where: { id }, select: { stockQuantity: true, stockVersion: true } });
  const state = async (id: string) =>
    prisma.order.findUniqueOrThrow({
      where: { id },
      select: { status: true, acceptedById: true, acceptedAt: true, inventoryDeductedAt: true, version: true },
    });

  beforeAll(async () => {
    prisma = await connectIsolated();
    connected = prisma;
    const db = prisma as unknown as PrismaService;
    kitchen = new KitchenService(db);
    ingredients = new IngredientsService(db);
    const users = await prisma.user.findMany({
      select: { id: true, fullName: true },
      orderBy: { createdAt: 'asc' },
      take: 2,
    });
    if (users.length === 0) throw new Error('Refusing to run: restaurant_test has no user to use as actor.');
    cooks = users.map((u) => u.id);
    const first = users[0];
    if (!first) throw new Error('unreachable');
    const owner: AuthenticatedStaff = {
      id: first.id,
      fullName: first.fullName,
      email: 'f12@example.test',
      role: 'OWNER',
      sessionId: 'n/a',
    };
    archiveActor = owner;

    const existing = await prisma.menuItem.findFirst({ where: { name: `${FIXTURE} dish` }, select: { id: true } });
    if (existing) dishId = existing.id;
    else {
      const menu = new MenuService(db);
      const category =
        (await prisma.menuCategory.findFirst({ where: { name: FIXTURE }, select: { id: true } })) ??
        (await (async () => {
          if ((await prisma.menuCategory.count()) >= MAX_CATEGORIES) {
            throw new Error('Refusing to run: restaurant_test has no room for the F12 fixture category.');
          }
          return menu.createCategory({ name: FIXTURE }, owner);
        })());
      dishId = (await menu.createItem({ name: `${FIXTURE} dish`, categoryId: category.id, price: '100' }, owner)).id;
    }

    // ONE shared fixture table outside 9000-9999 (that range must stay empty for the F06 suite), reused by every run:
    // accepted test orders reference it permanently (append-only movements), so a per-run table could never be removed.
    const fixtureTable =
      (await prisma.restaurantTable.findFirst({
        where: { number: FIXTURE_TABLE_NUMBER },
        select: { id: true, label: true },
      })) ??
      (await prisma.restaurantTable.create({
        data: { number: FIXTURE_TABLE_NUMBER, label: FIXTURE, isActive: false, orderingTokenHash: null },
        select: { id: true, label: true },
      }));
    if (fixtureTable.label !== FIXTURE) {
      throw new Error(
        `Refusing to run: table ${String(FIXTURE_TABLE_NUMBER)} on restaurant_test is not the F12 fixture.`,
      );
    }
    tableId = fixtureTable.id;
  }, 60_000);

  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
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
              run: () => archiveThroughService(ingredients, owned, archiveActor),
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
    await runCleanup('F12', connected, steps);
  }, 60_000);

  it('accept deducts every requirement once, writes STOCK_OUT movements and records the actor (D4)', async () => {
    const cheese = await ingredient('cheese', '1000');
    const flour = await ingredient('flour', '500.5');
    const order = await pendingOrder([
      { ingredientId: cheese, quantity: '450' },
      { ingredientId: flour, quantity: '200.250' },
    ]);
    const cook = cooks[0] ?? '';
    const result = await kitchen.startPreparing(order.id, cook, 'f12-live');
    expect(result).toMatchObject({ replayed: false, order: { status: 'PREPARING', orderNumber: order.orderNumber } });
    expect(JSON.stringify(result)).not.toMatch(/price|subtotal|hash|acceptedBy/i);

    expect((await stockOf(cheese)).stockQuantity.toFixed(3)).toBe('550.000');
    expect((await stockOf(cheese)).stockVersion).toBe(1n);
    expect((await stockOf(flour)).stockQuantity.toFixed(3)).toBe('300.250');
    const movements = await prisma.inventoryMovement.findMany({
      where: { orderId: order.id },
      orderBy: { ingredientId: 'asc' },
      select: { ingredientId: true, type: true, quantityDelta: true, balanceAfter: true, actorId: true },
    });
    expect(movements.map((m) => [m.type, m.quantityDelta.toFixed(3), m.balanceAfter.toFixed(3), m.actorId])).toEqual(
      [cheese, flour]
        .sort()
        .map((id) =>
          id === cheese ? ['STOCK_OUT', '-450.000', '550.000', cook] : ['STOCK_OUT', '-200.250', '300.250', cook],
        ),
    );
    const row = await state(order.id);
    expect(row).toMatchObject({ status: 'PREPARING', acceptedById: cook, version: 1 });
    expect(row.inventoryDeductedAt?.getTime()).toBe(row.acceptedAt?.getTime());

    // D5: the same cook's retry is a replay with no second deduction.
    expect((await kitchen.startPreparing(order.id, cook)).replayed).toBe(true);
    expect(await prisma.inventoryMovement.count({ where: { orderId: order.id } })).toBe(2);
    expect((await stockOf(cheese)).stockQuantity.toFixed(3)).toBe('550.000');
  });

  it('8 concurrent accepts of one order deduct exactly once', async () => {
    const cheese = await ingredient('race', '1000');
    const order = await pendingOrder([{ ingredientId: cheese, quantity: '300' }]);
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => kitchen.startPreparing(order.id, cooks[i % cooks.length] ?? '')),
    );
    const fresh = results.filter((r) => r.status === 'fulfilled' && !r.value.replayed);
    expect(fresh).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(ConflictException);
    expect(await prisma.inventoryMovement.count({ where: { orderId: order.id } })).toBe(1);
    expect((await stockOf(cheese)).stockQuantity.toFixed(3)).toBe('700.000');
    expect((await stockOf(cheese)).stockVersion).toBe(1n);
  });

  it('two orders competing for the last stock: one wins, the other gets 409 and stays PENDING; never negative', async () => {
    const egg = await ingredient('egg', '3', 'PCS');
    const a = await pendingOrder([{ ingredientId: egg, quantity: '2' }]);
    const b = await pendingOrder([{ ingredientId: egg, quantity: '2' }]);
    const [ra, rb] = await Promise.allSettled([
      kitchen.startPreparing(a.id, cooks[0] ?? ''),
      kitchen.startPreparing(b.id, cooks[0] ?? ''),
    ]);
    const outcomes = [ra, rb].map((r) => r.status);
    expect(outcomes.sort()).toEqual(['fulfilled', 'rejected']);
    const loser = ra.status === 'rejected' ? a : b;
    const reason = (ra.status === 'rejected' ? ra.reason : rb.status === 'rejected' ? rb.reason : null) as Error;
    expect(reason).toBeInstanceOf(ConflictException);
    expect(reason.message).toBe(
      `Not enough stock to start order #${String(loser.orderNumber)}: ${RUN} egg (need 2 pcs, have 1 pcs). Ask the owner to restock.`,
    );
    expect((await state(loser.id)).status).toBe('PENDING');
    expect((await stockOf(egg)).stockQuantity.toFixed(3)).toBe('1.000');
  });

  it('insufficient stock and archived ingredients leave the order PENDING with nothing written (D3, D6)', async () => {
    const low = await ingredient('low', '10');
    const ok = await ingredient('ok', '100');
    const short = await pendingOrder([
      { ingredientId: low, quantity: '10.001' },
      { ingredientId: ok, quantity: '5' },
    ]);
    await expect(kitchen.startPreparing(short.id, cooks[0] ?? '')).rejects.toThrow(/need 10.001 g, have 10 g/);
    const gone = await ingredient('archived', '100');
    const archived = await pendingOrder([{ ingredientId: gone, quantity: '1' }]);
    await prisma.ingredient.update({ where: { id: gone }, data: { isArchived: true } });
    await expect(kitchen.startPreparing(archived.id, cooks[0] ?? '')).rejects.toThrow(/no longer in the stock list/);

    for (const id of [short.id, archived.id]) {
      expect(await state(id)).toMatchObject({
        status: 'PENDING',
        acceptedById: null,
        inventoryDeductedAt: null,
        version: 0,
      });
      expect(await prisma.inventoryMovement.count({ where: { orderId: id } })).toBe(0);
    }
    expect((await stockOf(ok)).stockQuantity.toFixed(3)).toBe('100.000');
    expect((await stockOf(ok)).stockVersion).toBe(0n);
    await expect(kitchen.startPreparing('0190a000-0000-7000-8000-0000000000ff', cooks[0] ?? '')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('rolls back the first deduction when a later movement insert fails (unique backstop)', async () => {
    const one = await ingredient('rollback one', '100');
    const two = await ingredient('rollback two', '100');
    const [first, second] = [one, two].sort();
    const order = await pendingOrder([
      { ingredientId: one, quantity: '10' },
      { ingredientId: two, quantity: '10' },
    ]);
    // A pre-existing STOCK_OUT for the SECOND ingredient (in lock order) makes the later insert violate the unique index.
    await prisma.inventoryMovement.create({
      data: {
        ingredientId: second ?? '',
        orderId: order.id,
        type: 'STOCK_OUT',
        quantityDelta: '-1',
        balanceAfter: '99',
        actorId: cooks[0] ?? '',
        reason: `${RUN} pre-existing`,
      },
    });
    await expect(kitchen.startPreparing(order.id, cooks[0] ?? '')).rejects.toThrow('This order was already accepted.');
    expect((await stockOf(first ?? '')).stockQuantity.toFixed(3)).toBe('100.000');
    expect((await stockOf(first ?? '')).stockVersion).toBe(0n);
    expect(await prisma.inventoryMovement.count({ where: { orderId: order.id } })).toBe(1);
    expect((await state(order.id)).status).toBe('PENDING');
  });

  it('waits for a concurrent stock lock, and returns 503 with no change when the lock outlasts lock_timeout', async () => {
    const flour = await ingredient('locked', '100');
    const quick = await pendingOrder([{ ingredientId: flour, quantity: '10' }]);
    const slow = await pendingOrder([{ ingredientId: flour, quantity: '10' }]);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM ingredients WHERE id = ${flour}::uuid FOR UPDATE`;
        locked();
        await gate;
      },
      { timeout: 20_000 },
    );
    await isLocked;
    const waiting = kitchen.startPreparing(quick.id, cooks[0] ?? '');
    await sleep(500);
    release();
    await holder;
    expect((await waiting).order.status).toBe('PREPARING');

    let release2!: () => void;
    const gate2 = new Promise<void>((resolve) => (release2 = resolve));
    let locked2!: () => void;
    const isLocked2 = new Promise<void>((resolve) => (locked2 = resolve));
    const holder2 = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM ingredients WHERE id = ${flour}::uuid FOR UPDATE`;
        locked2();
        await gate2;
      },
      { timeout: 20_000 },
    );
    await isLocked2;
    await expect(kitchen.startPreparing(slow.id, cooks[0] ?? '')).rejects.toBeInstanceOf(ServiceUnavailableException);
    release2();
    await holder2;
    expect((await state(slow.id)).status).toBe('PENDING');
    expect((await stockOf(flour)).stockQuantity.toFixed(3)).toBe('90.000');
  });

  it('database CHECKs back up the rules: no PREPARING without acceptance, no negative stock', async () => {
    const egg = await ingredient('check', '1', 'PCS');
    const order = await pendingOrder([{ ingredientId: egg, quantity: '1' }]);
    await expect(prisma.order.update({ where: { id: order.id }, data: { status: 'PREPARING' } })).rejects.toThrow(
      /orders_accepted_state_chk/,
    );
    await expect(prisma.ingredient.update({ where: { id: egg }, data: { stockQuantity: '-1' } })).rejects.toThrow(
      /ingredients_stock_non_negative_chk/,
    );
    expect((await state(order.id)).status).toBe('PENDING');
  });
});
