import { ConflictException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createFakeKitchenDb, type FakeKitchenDb, kitchenIngredient } from '../../test/support/fake-kitchen-db.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { KitchenService } from './kitchen.service.js';
import { quantityText } from './kitchen.types.js';

const TABLE = { id: '0190a000-0000-7000-8000-0000000000a1', number: 7, label: 'Window' };
const COOK = '0190a000-0000-7000-8000-000000000002';
const COOK_2 = '0190a000-0000-7000-8000-000000000004';
const FLOUR = '0190a000-0000-7000-8000-0000000000c1';
const CHEESE = '0190a000-0000-7000-8000-0000000000c2';
const EGG = '0190a000-0000-7000-8000-0000000000c3';

let db: FakeKitchenDb;
let service: KitchenService;
const logged: string[] = [];

function seed() {
  db = createFakeKitchenDb({
    tables: [TABLE],
    users: [COOK, COOK_2],
    ingredients: [
      kitchenIngredient({ id: FLOUR, name: 'Flour', unit: 'G', stock: '1000.000' }),
      kitchenIngredient({ id: CHEESE, name: 'Mozzarella', unit: 'G', stock: '450.000', stockVersion: 3n }),
      kitchenIngredient({ id: EGG, name: 'Egg', unit: 'PCS', stock: '2.000' }),
    ],
  });
  service = new KitchenService(db as unknown as PrismaService);
}

function pizzaOrder(quantity = 3) {
  return db.addOrder({
    tableId: TABLE.id,
    items: [
      { name: 'Pizza', quantity, instructions: 'less <b>spicy</b>' },
      { name: 'Garlic bread', quantity: 1 },
    ],
    requirements: [
      { ingredientId: CHEESE, quantity: (150 * quantity).toFixed(3) },
      { ingredientId: FLOUR, quantity: '200.500' },
    ],
  });
}

const ingredient = (id: string) => db.state.ingredients.find((i) => i.id === id);
const orderRow = (id: string) => db.state.orders.find((o) => o.id === id);

beforeEach(() => {
  logged.length = 0;
  const capture = (m: unknown) => {
    logged.push(String(m));
  };
  vi.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  seed();
});

describe('quantityText', () => {
  it('formats thousandths with grouping, trimmed decimals and the unit', () => {
    expect(quantityText(2_401_000n, 'G')).toBe('2,401 g');
    expect(quantityText(6_500n, 'ML')).toBe('6.5 ml');
    expect(quantityText(0n, 'PCS')).toBe('0 pcs');
    expect(quantityText(1_234n, 'G')).toBe('1.234 g');
  });
});

describe('KitchenService.queue', () => {
  it('returns PENDING orders oldest first with the D7 kitchen view only', async () => {
    const first = pizzaOrder();
    const second = db.addOrder({ tableId: TABLE.id, items: [{ name: 'Tea', quantity: 2 }], requirements: [] });
    await service.startPreparing(second.id, COOK);
    const third = db.addOrder({ tableId: TABLE.id, items: [{ name: 'Soup', quantity: 1 }], requirements: [] });

    const { orders } = await service.queue();
    expect(orders.map((o) => o.orderNumber)).toEqual([first.orderNumber, third.orderNumber]);
    expect(orders[0]).toEqual({
      id: first.id,
      orderNumber: first.orderNumber,
      status: 'PENDING',
      table: { number: 7, label: 'Window' },
      items: [
        { name: 'Garlic bread', quantity: 1, instructions: null, imageUrl: null },
        { name: 'Pizza', quantity: 3, instructions: 'less <b>spicy</b>', imageUrl: null },
      ],
      createdAt: first.createdAt.toISOString(),
      acceptedAt: null,
      readyAt: null,
    });
    expect(JSON.stringify(orders)).not.toMatch(/price|subtotal|payment|tracking|hash|acceptedBy/i);
  });
});

describe('KitchenService.startPreparing', () => {
  it('deducts every requirement once, writes STOCK_OUT movements and moves the order to PREPARING', async () => {
    const order = pizzaOrder();
    const result = await service.startPreparing(order.id, COOK, 'req-1');

    expect(result.replayed).toBe(false);
    expect(result.order.status).toBe('PREPARING');
    expect(result.order.acceptedAt).not.toBeNull();
    expect(ingredient(CHEESE)).toMatchObject({ stock: '0.000', stockVersion: 4n });
    expect(ingredient(FLOUR)).toMatchObject({ stock: '799.500', stockVersion: 1n });
    expect(ingredient(EGG)).toMatchObject({ stock: '2.000', stockVersion: 0n });
    expect(db.state.movements).toHaveLength(2);
    expect(db.state.movements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ingredientId: CHEESE,
          orderId: order.id,
          type: 'STOCK_OUT',
          quantityDelta: '-450.000',
          balanceAfter: '0.000',
          actorId: COOK,
        }),
        expect.objectContaining({ ingredientId: FLOUR, quantityDelta: '-200.500', balanceAfter: '799.500' }),
      ]),
    );
    expect(orderRow(order.id)).toMatchObject({ status: 'PREPARING', acceptedById: COOK, version: 1 });
    expect(orderRow(order.id)?.inventoryDeductedAt).toEqual(orderRow(order.id)?.acceptedAt);

    // Lock order: lock_timeout, the order row, then the ingredients in id order.
    expect(db.sql[0]).toContain('lock_timeout');
    expect(db.sql[1]).toMatch(/FROM orders WHERE id = .* FOR UPDATE/);
    expect(db.sql[2]).toMatch(/FROM ingredients WHERE id = ANY\(.*ORDER BY id FOR UPDATE/);
    expect(logged.join('\n')).toContain(
      `kitchen_order_accepted order=${order.id} number=${String(order.orderNumber)} actor=${COOK} ingredients=2 [req-1]`,
    );
    expect(logged.join('\n')).not.toContain('spicy');
  });

  it('insufficient stock: 409 naming each shortage, order stays PENDING and nothing is written', async () => {
    const order = db.addOrder({
      tableId: TABLE.id,
      items: [{ name: 'Omelette', quantity: 3 }],
      requirements: [
        { ingredientId: EGG, quantity: '3.000' },
        { ingredientId: FLOUR, quantity: '2401.000' },
        { ingredientId: CHEESE, quantity: '100.000' },
      ],
    });
    const error = await service.startPreparing(order.id, COOK).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as Error).message).toBe(
      `Not enough stock to start order #${String(order.orderNumber)}: Egg (need 3 pcs, have 2 pcs), ` +
        'Flour (need 2,401 g, have 1,000 g). Ask the owner to restock.',
    );
    expect(orderRow(order.id)).toMatchObject({ status: 'PENDING', acceptedById: null, inventoryDeductedAt: null });
    expect(ingredient(CHEESE)).toMatchObject({ stock: '450.000', stockVersion: 3n });
    expect(db.state.movements).toHaveLength(0);
    expect(logged.join('\n')).toContain('kitchen_accept_rejected reason=insufficient_stock');
  });

  it('exactly the available stock is allowed and leaves zero (never negative)', async () => {
    const order = db.addOrder({
      tableId: TABLE.id,
      items: [{ name: 'Egg fry', quantity: 2 }],
      requirements: [{ ingredientId: EGG, quantity: '2.000' }],
    });
    await service.startPreparing(order.id, COOK);
    expect(ingredient(EGG)?.stock).toBe('0.000');
  });

  it('archived ingredient in the snapshot: 409, order stays PENDING (D6)', async () => {
    const order = pizzaOrder();
    const cheese = ingredient(CHEESE);
    if (cheese) cheese.isArchived = true;
    await expect(service.startPreparing(order.id, COOK)).rejects.toThrow(/no longer in the stock list/);
    expect(orderRow(order.id)?.status).toBe('PENDING');
    expect(ingredient(FLOUR)?.stock).toBe('1000.000');
    expect(db.state.movements).toHaveLength(0);
  });

  it('same cook retry returns 200-style replay without a second deduction (D5)', async () => {
    const order = pizzaOrder(1);
    await service.startPreparing(order.id, COOK);
    const again = await service.startPreparing(order.id.toUpperCase(), COOK);
    expect(again.replayed).toBe(true);
    expect(again.order.status).toBe('PREPARING');
    expect(ingredient(CHEESE)?.stock).toBe('300.000');
    expect(db.state.movements).toHaveLength(2);
  });

  it('another cook gets 409 after the order was accepted', async () => {
    const order = pizzaOrder(1);
    await service.startPreparing(order.id, COOK);
    await expect(service.startPreparing(order.id, COOK_2)).rejects.toThrow(
      `Order #${String(order.orderNumber)} was already accepted by another cook.`,
    );
    expect(db.state.movements).toHaveLength(2);
  });

  it('concurrent accepts by several cooks deduct exactly once', async () => {
    const order = pizzaOrder(1);
    const results = await Promise.allSettled(
      [COOK_2, COOK, COOK_2, COOK_2, COOK_2, COOK_2].map((c) => service.startPreparing(order.id, c)),
    );
    const fresh = results.filter((r) => r.status === 'fulfilled' && !r.value.replayed);
    expect(fresh).toHaveLength(1);
    // Losers: 409 for the other cook, or an idempotent replay for the cook who won (D5) - never a second deduction.
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(ConflictException);
    }
    expect(ingredient(CHEESE)?.stock).toBe('300.000');
    expect(db.state.movements).toHaveLength(2);
  });

  it('cancelled order: 409; unknown order: 404', async () => {
    const order = pizzaOrder(1);
    const row = orderRow(order.id);
    if (row) row.status = 'CANCELLED';
    await expect(service.startPreparing(order.id, COOK)).rejects.toThrow(/was cancelled/);
    await expect(service.startPreparing('0190a000-0000-7000-8000-0000000000ff', COOK)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('rolls back every stock change and movement when a later step fails', async () => {
    const order = pizzaOrder(1);
    db.hooks.beforeOrderUpdate = () => {
      throw new Error('boom');
    };
    await expect(service.startPreparing(order.id, COOK)).rejects.toThrow('boom');
    expect(ingredient(CHEESE)).toMatchObject({ stock: '450.000', stockVersion: 3n });
    expect(ingredient(FLOUR)).toMatchObject({ stock: '1000.000', stockVersion: 0n });
    expect(db.state.movements).toHaveLength(0);
    expect(orderRow(order.id)?.status).toBe('PENDING');
  });

  it('maps a lock timeout to 503 and a duplicate movement (DB backstop) to 409', async () => {
    const order = pizzaOrder(1);
    db.hooks.failNextTransaction = Object.assign(new Error('timeout'), { code: 'P2028' });
    await expect(service.startPreparing(order.id, COOK)).rejects.toBeInstanceOf(ServiceUnavailableException);

    db.state.movements.push({
      id: 'm-existing',
      ingredientId: CHEESE,
      orderId: order.id,
      type: 'STOCK_OUT',
      quantityDelta: '-1.000',
      balanceAfter: '449.000',
      actorId: COOK,
    });
    await expect(service.startPreparing(order.id, COOK)).rejects.toThrow('This order was already accepted.');
    expect(orderRow(order.id)?.status).toBe('PENDING');
    expect(ingredient(CHEESE)?.stock).toBe('450.000');
  });
});

describe('KitchenService.markReady (F13)', () => {
  const stockSnapshot = () => JSON.stringify(db.state.ingredients.map((i) => [i.id, i.stock, String(i.stockVersion)]));

  it('PREPARING -> READY with readyBy/readyAt by any cook (D3); stock and movements are untouched', async () => {
    const order = pizzaOrder(1);
    await service.startPreparing(order.id, COOK);
    const stock = stockSnapshot();
    const accepted = { ...orderRow(order.id) };
    db.sql.length = 0;

    const result = await service.markReady(order.id.toUpperCase(), COOK_2, 'req-9');
    expect(result).toMatchObject({ replayed: false, order: { status: 'READY' } });
    expect(result.order.readyAt).toEqual(expect.any(String));
    expect(orderRow(order.id)).toMatchObject({
      status: 'READY',
      readyById: COOK_2,
      acceptedById: COOK,
      acceptedAt: accepted.acceptedAt,
      inventoryDeductedAt: accepted.inventoryDeductedAt,
      version: 2,
    });
    expect(stockSnapshot()).toBe(stock);
    expect(db.state.movements).toHaveLength(2);
    expect(db.sql).toHaveLength(2);
    expect(db.sql[0]).toContain('lock_timeout');
    expect(db.sql[1]).toMatch(/FROM orders WHERE id = .* FOR UPDATE/);
    expect(logged.join('\n')).toContain(
      `kitchen_order_ready order=${order.id} number=${String(order.orderNumber)} actor=${COOK_2} [req-9]`,
    );
    expect(logged.join('\n')).not.toContain('spicy');
  });

  it('same cook retry is a replay that keeps readyAt; another cook gets 409 (D4)', async () => {
    const order = pizzaOrder(1);
    await service.startPreparing(order.id, COOK);
    const first = await service.markReady(order.id, COOK);
    const again = await service.markReady(order.id, COOK);
    expect(again).toEqual({ order: first.order, replayed: true });
    await expect(service.markReady(order.id, COOK_2)).rejects.toThrow(
      `Order #${String(order.orderNumber)} was already marked ready.`,
    );
    expect(orderRow(order.id)).toMatchObject({ readyById: COOK, version: 2 });
  });

  it.each([
    ['PENDING', /has not been started yet/, 'not_started'],
    ['CANCELLED', /was cancelled/, 'cancelled'],
    ['SERVED', /already marked ready/, 'already_ready'],
  ] as const)('illegal transition from %s: 409, logged, unchanged', async (status, message, reason) => {
    const order = pizzaOrder(1);
    const row = orderRow(order.id);
    if (row) row.status = status;
    await expect(service.markReady(order.id, COOK)).rejects.toThrow(message);
    expect(orderRow(order.id)).toMatchObject({ status, readyById: null, readyAt: null, version: 0 });
    expect(logged.join('\n')).toContain(`kitchen_ready_rejected reason=${reason}`);
  });

  it('a READY order cannot be started again, so stock is never deducted twice', async () => {
    const order = pizzaOrder(1);
    await service.startPreparing(order.id, COOK);
    await service.markReady(order.id, COOK);
    await expect(service.startPreparing(order.id, COOK_2)).rejects.toBeInstanceOf(ConflictException);
    expect(orderRow(order.id)?.status).toBe('READY');
    expect(db.state.movements).toHaveLength(2);
  });

  it('concurrent calls change the order once; unknown order 404; lock timeout 503', async () => {
    const order = pizzaOrder(1);
    await service.startPreparing(order.id, COOK);
    const results = await Promise.allSettled([COOK, COOK_2, COOK_2, COOK].map((c) => service.markReady(order.id, c)));
    expect(results.filter((r) => r.status === 'fulfilled' && !r.value.replayed)).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(ConflictException);
    expect(orderRow(order.id)?.version).toBe(2);
    await expect(service.markReady('0190a000-0000-7000-8000-0000000000ff', COOK)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    db.hooks.failNextTransaction = Object.assign(new Error('timeout'), { code: 'P2028' });
    await expect(service.markReady(order.id, COOK)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('lists are separate and ordered by when the order entered them', async () => {
    const a = pizzaOrder(1);
    const b = db.addOrder({ tableId: TABLE.id, items: [{ name: 'Tea', quantity: 1 }], requirements: [] });
    const c = db.addOrder({ tableId: TABLE.id, items: [{ name: 'Soup', quantity: 1 }], requirements: [] });
    for (const o of [a, b, c]) await service.startPreparing(o.id, COOK);
    const at = (id: string, field: 'acceptedAt' | 'readyAt', minute: number) => {
      const row = orderRow(id);
      if (row) row[field] = new Date(Date.UTC(2026, 11, 22, 12, minute));
    };
    at(a.id, 'acceptedAt', 3);
    at(b.id, 'acceptedAt', 1);
    at(c.id, 'acceptedAt', 2);
    const numbers = async (status: 'PENDING' | 'PREPARING' | 'READY') =>
      (await service.queue(status)).orders.map((o) => o.orderNumber);
    expect(await numbers('PREPARING')).toEqual([b.orderNumber, c.orderNumber, a.orderNumber]);
    await service.markReady(a.id, COOK);
    await service.markReady(b.id, COOK);
    at(a.id, 'readyAt', 10);
    at(b.id, 'readyAt', 11);
    expect(await numbers('READY')).toEqual([a.orderNumber, b.orderNumber]);
    expect(await numbers('PREPARING')).toEqual([c.orderNumber]);
    expect(await numbers('PENDING')).toEqual([]);
  });
});
