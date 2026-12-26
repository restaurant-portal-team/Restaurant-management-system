import {
  BadRequestException,
  ConflictException,
  HttpException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { hashOrderingToken } from '../tables/ordering-token.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  createFakeOrderDb,
  type FakeOrderDb,
  fakeOrderTable,
  type FakeStoredOrder,
} from '../../test/support/fake-order-db.js';
import type { PlaceOrderDto } from './dto/order.dto.js';
import {
  BUSY_MESSAGE,
  DUPLICATE_DISH_MESSAGE,
  INVALID_TABLE_MESSAGE,
  OrdersService,
  PENDING_LIMIT_MESSAGE,
  REFERENCE_REUSED_MESSAGE,
  TOTAL_ITEMS_MESSAGE,
  TRACKING_TOKEN_MESSAGE,
  UNAVAILABLE_MESSAGE,
} from './orders.service.js';

const CAT = '0190b000-0000-7000-8000-0000000000c1';
const OFF_CAT = '0190b000-0000-7000-8000-0000000000c2';
const PIZZA = '0190b000-0000-7000-8000-0000000000d1';
const KARAHI = '0190b000-0000-7000-8000-0000000000d2';
const DRAFT = '0190b000-0000-7000-8000-0000000000d3';
const ARCHIVED = '0190b000-0000-7000-8000-0000000000d4';
const HIDDEN = '0190b000-0000-7000-8000-0000000000d5';
const NO_RECIPE = '0190b000-0000-7000-8000-0000000000d6';
const CHEESE = '0190b000-0000-7000-8000-0000000000a1';
const CHICKEN = '0190b000-0000-7000-8000-0000000000a2';
const UNKNOWN = '0190b000-0000-7000-8000-0000000000ff';

const newToken = (): string => randomBytes(32).toString('base64url');

let db: FakeOrderDb;
let service: OrdersService;
let tableToken: string;
let tableId: string;
let logs: string[];

function seed(extraOrders: FakeStoredOrder[] = []) {
  const { table, token } = fakeOrderTable({ number: 7, label: 'Window' });
  const inactive = fakeOrderTable({ number: 8, isActive: false });
  tableToken = token;
  tableId = table.id;
  const dish = (id: string, name: string, price: string, extra: object = {}) => ({
    id,
    categoryId: CAT,
    name,
    price,
    isAvailable: true,
    isArchived: false,
    ...extra,
  });
  db = createFakeOrderDb({
    tables: [table, inactive.table],
    categories: [
      { id: CAT, isActive: true },
      { id: OFF_CAT, isActive: false },
    ],
    dishes: [
      dish(PIZZA, 'Chicken Pizza', '1200.50'),
      dish(KARAHI, 'Chicken Karahi', '1800.00'),
      dish(DRAFT, 'Draft', '10.00', { isAvailable: false }),
      dish(ARCHIVED, 'Archived', '10.00', { isAvailable: false, isArchived: true }),
      dish(HIDDEN, 'Hidden', '10.00', { categoryId: OFF_CAT }),
      dish(NO_RECIPE, 'No recipe', '10.00'),
    ],
    ingredients: [
      { id: CHEESE, stock: '5000.000' },
      { id: CHICKEN, stock: '9000.000' },
    ],
    recipes: [
      { menuItemId: PIZZA, ingredientId: CHEESE, quantityPerDish: '150.000' },
      { menuItemId: PIZZA, ingredientId: CHICKEN, quantityPerDish: '100.500' },
      { menuItemId: KARAHI, ingredientId: CHICKEN, quantityPerDish: '250.000' },
      { menuItemId: DRAFT, ingredientId: CHEESE, quantityPerDish: '1.000' },
      { menuItemId: HIDDEN, ingredientId: CHEESE, quantityPerDish: '1.000' },
    ],
    orders: extraOrders,
  });
  service = new OrdersService(db as unknown as PrismaService);
}

function dishById(id: string) {
  const found = db.state.dishes.find((d) => d.id === id);
  if (found === undefined) throw new Error(`test setup: no dish ${id}`);
  return found;
}

const dto = (items: PlaceOrderDto['items'], overrides: Partial<PlaceOrderDto> = {}): PlaceOrderDto => ({
  tableToken,
  trackingToken: newToken(),
  items,
  ...overrides,
});

async function rejects(promise: Promise<unknown>, type: new (...args: never[]) => Error, message: string) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(type);
  expect((error as Error).message).toBe(message);
}

beforeEach(() => {
  logs = [];
  const capture = (m: unknown) => {
    logs.push(String(m));
  };
  vi.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  seed();
});

describe('OrdersService.placeOrder', () => {
  it('creates a PENDING, UNPAID order with server prices, snapshots and aggregated ingredient requirements', async () => {
    const result = await service.placeOrder(
      dto([
        { menuItemId: PIZZA, quantity: 3, instructions: '  less spicy  ' },
        { menuItemId: KARAHI, quantity: 2 },
      ]),
      'req-1',
    );
    expect(result.replayed).toBe(false);
    expect(result.order).toEqual({
      orderNumber: 101,
      status: 'PENDING',
      table: { number: 7, label: 'Window' },
      items: [
        { name: 'Chicken Karahi', unitPrice: '1800.00', quantity: 2, instructions: null, lineTotal: '3600.00' },
        { name: 'Chicken Pizza', unitPrice: '1200.50', quantity: 3, instructions: 'less spicy', lineTotal: '3601.50' },
      ],
      subtotal: '7201.50',
      createdAt: '2026-12-21T12:00:00.000Z',
    });
    const [stored] = db.state.orders;
    expect(stored).toMatchObject({ tableId, status: 'PENDING', paymentStatus: 'UNPAID', subtotal: '7201.50' });
    expect(stored?.inventoryDeductedAt).toBeNull();
    expect(db.state.items.map((i) => [i.nameSnapshot, i.unitPriceSnapshot, i.quantity])).toEqual([
      ['Chicken Pizza', '1200.50', 3],
      ['Chicken Karahi', '1800.00', 2],
    ]);
    // cheese 3 x 150 = 450; chicken 3 x 100.5 + 2 x 250 = 801.5
    expect(db.state.requirements.map((r) => [r.ingredientId, r.requiredQuantity]).sort()).toEqual([
      [CHEESE, '450.000'],
      [CHICKEN, '801.500'],
    ]);
  });

  it('never touches stock (D4)', async () => {
    await service.placeOrder(dto([{ menuItemId: PIZZA, quantity: 20 }]));
    expect(db.state.ingredients).toEqual([
      { id: CHEESE, stock: '5000.000' },
      { id: CHICKEN, stock: '9000.000' },
    ]);
    expect(db.sql.join('\n')).not.toMatch(/ingredients|inventory_movements|stock/i);
  });

  it('stores only the tracking token hash, takes the locks in order and uses READ COMMITTED', async () => {
    const trackingToken = newToken();
    await service.placeOrder(dto([{ menuItemId: PIZZA, quantity: 1 }], { trackingToken }));
    expect(db.state.orders[0]?.trackingTokenHash).toBe(hashOrderingToken(trackingToken));
    expect(JSON.stringify(db.state)).not.toContain(trackingToken);
    const order = db.sql.map((s) =>
      s.includes('lock_timeout')
        ? 'timeout'
        : s.includes('restaurant_tables')
          ? 'table'
          : s.includes('advisory')
            ? 'advisory'
            : 'dishes',
    );
    expect(order).toEqual(['timeout', 'table', 'advisory', 'dishes']);
    expect(db.transactions).toContainEqual(expect.objectContaining({ isolationLevel: 'ReadCommitted' }));
  });

  it('logs ids and counts only - no tokens, names or instructions', async () => {
    const trackingToken = newToken();
    await service.placeOrder(
      dto([{ menuItemId: PIZZA, quantity: 2, instructions: 'secret note' }], { trackingToken }),
      'req-9',
    );
    const line = logs.find((l) => l.startsWith('order_placed'));
    expect(line).toMatch(/^order_placed order=\S+ number=101 table=\S+ lines=1 items=2 \[req-9\]$/);
    const all = logs.join('\n');
    for (const secret of [trackingToken, tableToken, 'secret note', 'Chicken Pizza']) expect(all).not.toContain(secret);
  });

  it.each([
    ['unknown token', () => newToken()],
    ['non-canonical token', () => 'not-a-token'],
    ['inactive table', () => 'inactive'],
  ])('rejects an %s with 404 and creates nothing', async (_name, token) => {
    let value = token();
    if (value === 'inactive') {
      const off = fakeOrderTable({ number: 9, isActive: false });
      db.state.tables.push(off.table);
      value = off.token;
    }
    await rejects(
      service.placeOrder(dto([{ menuItemId: PIZZA, quantity: 1 }], { tableToken: value })),
      NotFoundException,
      INVALID_TABLE_MESSAGE,
    );
    expect(db.state.orders).toHaveLength(0);
    expect(logs.join('\n')).toContain('order_table_rejected stage=place');
  });

  it('rejects a rotated-away token (old hash no longer stored)', async () => {
    const table = db.state.tables[0];
    if (table) table.orderingTokenHash = hashOrderingToken(newToken());
    await rejects(
      service.placeOrder(dto([{ menuItemId: PIZZA, quantity: 1 }])),
      NotFoundException,
      INVALID_TABLE_MESSAGE,
    );
  });

  it('rejects a malformed tracking token with 400 before any database access', async () => {
    await rejects(
      service.placeOrder(dto([{ menuItemId: PIZZA, quantity: 1 }], { trackingToken: 'abc' })),
      BadRequestException,
      TRACKING_TOKEN_MESSAGE,
    );
    expect(db.sql).toHaveLength(0);
  });

  it.each([
    ['a draft dish', DRAFT],
    ['an archived dish', ARCHIVED],
    ['a dish in an inactive category', HIDDEN],
    ['a dish without a recipe', NO_RECIPE],
    ['an unknown dish', UNKNOWN],
  ])('rejects %s with 409 and rolls back', async (_name, id) => {
    await rejects(
      service.placeOrder(
        dto([
          { menuItemId: PIZZA, quantity: 1 },
          { menuItemId: id, quantity: 1 },
        ]),
      ),
      ConflictException,
      UNAVAILABLE_MESSAGE,
    );
    expect(db.state.orders).toHaveLength(0);
    expect(db.state.items).toHaveLength(0);
    expect(db.state.requirements).toHaveLength(0);
  });

  it('rejects duplicate dishes (case-insensitive ids) with 400', async () => {
    await rejects(
      service.placeOrder(
        dto([
          { menuItemId: PIZZA, quantity: 1 },
          { menuItemId: PIZZA.toUpperCase(), quantity: 2 },
        ]),
      ),
      BadRequestException,
      DUPLICATE_DISH_MESSAGE,
    );
  });

  it('rejects more than 50 items in total (D3) but accepts exactly 50', async () => {
    await rejects(
      service.placeOrder(
        dto([
          { menuItemId: PIZZA, quantity: 20 },
          { menuItemId: KARAHI, quantity: 20 },
          { menuItemId: DRAFT, quantity: 11 },
        ]),
      ),
      BadRequestException,
      TOTAL_ITEMS_MESSAGE,
    );
    dishById(DRAFT).isAvailable = true;
    const ok = await service.placeOrder(
      dto([
        { menuItemId: PIZZA, quantity: 20 },
        { menuItemId: KARAHI, quantity: 20 },
        { menuItemId: DRAFT, quantity: 10 },
      ]),
    );
    expect(ok.order.items.reduce((sum, i) => sum + i.quantity, 0)).toBe(50);
  });

  it.each([
    ['a newline', 'no\nonions'],
    ['a NUL byte', 'a\u0000b'],
    ['a C1 control', 'a\u0085b'],
    ['301 characters after trimming', 'x'.repeat(301)],
  ])('rejects instructions with %s', async (_name, instructions) => {
    await expect(service.placeOrder(dto([{ menuItemId: PIZZA, quantity: 1, instructions }]))).rejects.toThrow(
      'items[0].instructions must be at most 300 characters without control characters.',
    );
  });

  it('stores blank or null instructions as null and keeps Urdu text', async () => {
    const result = await service.placeOrder(
      dto([
        { menuItemId: PIZZA, quantity: 1, instructions: '   ' },
        { menuItemId: KARAHI, quantity: 1, instructions: 'کم مرچ' },
      ]),
    );
    expect(result.order.items.map((i) => i.instructions)).toEqual(['کم مرچ', null]);
  });

  it('D5: replaying the same tracking token returns the same order (200) without creating another', async () => {
    const body = dto([{ menuItemId: PIZZA, quantity: 2, instructions: 'extra cheese' }]);
    const first = await service.placeOrder(body);
    // Price change after the first order must not change the replayed snapshot.
    dishById(PIZZA).price = '9999.00';
    const second = await service.placeOrder({
      tableToken: body.tableToken,
      trackingToken: body.trackingToken,
      items: [{ menuItemId: PIZZA.toUpperCase(), quantity: 2, instructions: 'extra cheese' }],
    });
    expect(second).toEqual({ order: first.order, replayed: true });
    expect(db.state.orders).toHaveLength(1);
    expect(db.state.items).toHaveLength(1);
  });

  it('D5: concurrent submissions with one tracking token create exactly one order', async () => {
    const body = dto([{ menuItemId: PIZZA, quantity: 1 }]);
    const results = await Promise.all(Array.from({ length: 6 }, () => service.placeOrder(body)));
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(new Set(results.map((r) => r.order.orderNumber)).size).toBe(1);
    expect(db.state.orders).toHaveLength(1);
  });

  it('D5: a reused tracking token with different lines or another table is a 409 that reveals nothing', async () => {
    const body = dto([{ menuItemId: PIZZA, quantity: 1 }]);
    await service.placeOrder(body);
    await rejects(
      service.placeOrder(dto([{ menuItemId: PIZZA, quantity: 2 }], { trackingToken: body.trackingToken })),
      ConflictException,
      REFERENCE_REUSED_MESSAGE,
    );
    const other = fakeOrderTable({ number: 12 });
    db.state.tables.push(other.table);
    await rejects(
      service.placeOrder(dto(body.items, { trackingToken: body.trackingToken, tableToken: other.token })),
      ConflictException,
      REFERENCE_REUSED_MESSAGE,
    );
    expect(db.state.orders).toHaveLength(1);
  });

  it('maps a tracking-hash unique violation from a concurrent request on another table to 409', async () => {
    const body = dto([{ menuItemId: PIZZA, quantity: 1 }]);
    db.hooks.beforeInsert = () => {
      db.hooks.beforeInsert = undefined;
      db.state.orders.push({
        id: 'x',
        orderNumber: 1,
        tableId: 'other',
        status: 'PENDING',
        paymentStatus: 'UNPAID',
        trackingTokenHash: hashOrderingToken(body.trackingToken),
        subtotal: '1.00',
        inventoryDeductedAt: null,
        createdAt: new Date(),
      });
    };
    await rejects(service.placeOrder(body), ConflictException, REFERENCE_REUSED_MESSAGE);
  });

  it('D6: refuses an 11th PENDING order for one table with 429; other statuses and tables do not count', async () => {
    // seed() creates a fresh table, so the existing orders are attached to it after seeding.
    const existing = (status: FakeStoredOrder['status'], i: number): FakeStoredOrder => ({
      id: `o${String(i)}`,
      orderNumber: i,
      tableId: 'pending-assignment',
      status,
      paymentStatus: 'UNPAID',
      trackingTokenHash: hashOrderingToken(newToken()),
      subtotal: '1.00',
      inventoryDeductedAt: null,
      createdAt: new Date(),
    });
    seed([
      ...Array.from({ length: 9 }, (_, i) => existing('PENDING', i + 1)),
      existing('PREPARING', 20),
      existing('PENDING', 21),
    ]);
    db.state.orders.forEach((o, i) => {
      o.tableId = i === 10 ? 'another-table' : tableId;
    });
    await service.placeOrder(dto([{ menuItemId: PIZZA, quantity: 1 }]));
    const error = await service.placeOrder(dto([{ menuItemId: PIZZA, quantity: 1 }])).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(429);
    expect((error as HttpException).message).toBe(PENDING_LIMIT_MESSAGE);
  });

  it('maps lock timeouts and serialization failures to 503', async () => {
    db.failNextTransaction(Object.assign(new Error('lock timeout'), { code: 'P2034' }));
    await rejects(
      service.placeOrder(dto([{ menuItemId: PIZZA, quantity: 1 }])),
      ServiceUnavailableException,
      BUSY_MESSAGE,
    );
  });
});

describe('OrdersService.verifyTable', () => {
  it('returns only the table number and label', async () => {
    await expect(service.verifyTable(tableToken)).resolves.toEqual({ number: 7, label: 'Window' });
  });

  it('rejects unknown, malformed and inactive table tokens with the same 404', async () => {
    const off = fakeOrderTable({ number: 30, isActive: false });
    db.state.tables.push(off.table);
    for (const token of [newToken(), 'x', off.token]) {
      await rejects(service.verifyTable(token, 'r'), NotFoundException, INVALID_TABLE_MESSAGE);
    }
    expect(logs.filter((l) => l.startsWith('order_table_rejected stage=verify'))).toHaveLength(3);
  });
});
