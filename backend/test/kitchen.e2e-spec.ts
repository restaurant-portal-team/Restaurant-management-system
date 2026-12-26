/**
 * F12 kitchen e2e: the real AppModule (global throttling, CORS, Origin/CSRF, session auth, RBAC, ValidationPipe,
 * exception filter) with in-memory fakes. No database or credentials are needed. The e2e global throttle allows
 * 5 requests per route per test, so cases are split.
 */
import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { SESSION_COOKIE } from '../src/auth/auth.constants.js';
import { hashPassword } from '../src/auth/password.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { createFakeKitchenDb, type FakeKitchenDb, kitchenIngredient } from './support/fake-kitchen-db.js';
import { createFakeStaffDb, fakeUser } from './support/fake-staff-db.js';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct horse battery staple';
const OWNER_ID = '0190a000-0000-7000-8000-000000000001';
const COOK_ID = '0190a000-0000-7000-8000-000000000002';
const WAITER_ID = '0190a000-0000-7000-8000-000000000003';
const COOK_2_ID = '0190a000-0000-7000-8000-000000000004';
const TABLE = { id: '0190a000-0000-7000-8000-0000000000a1', number: 4, label: 'Patio' };
const CHEESE = '0190a000-0000-7000-8000-0000000000c2';
let passwordHash: string;
const logged: string[] = [];

function combinedDb(kitchen: FakeKitchenDb) {
  const active = { isActive: true, passwordHash, activatedAt: new Date('2026-11-02T09:00:00Z') };
  const staff = createFakeStaffDb([
    fakeUser({ id: OWNER_ID, role: 'OWNER', email: 'owner@example.com', ...active }),
    fakeUser({ id: COOK_ID, role: 'KITCHEN_STAFF', email: 'cook@example.com', ...active }),
    fakeUser({ id: COOK_2_ID, role: 'KITCHEN_STAFF', email: 'cook2@example.com', ...active }),
    fakeUser({ id: WAITER_ID, role: 'WAITER', email: 'waiter@example.com', ...active }),
  ]);
  const staffTransaction = staff.$transaction.bind(staff);
  return Object.assign(staff, {
    order: kitchen.order,
    orderIngredientRequirement: kitchen.orderIngredientRequirement,
    ingredient: kitchen.ingredient,
    inventoryMovement: kitchen.inventoryMovement,
    $executeRaw: kitchen.$executeRaw,
    $queryRaw: kitchen.$queryRaw,
    $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      kitchen.$transaction(() => staffTransaction(() => fn({ ...staff, ...kitchen.txClient }))),
  });
}

async function createApp(db: object): Promise<INestApplication<App>> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(db)
    .compile();
  const app = moduleRef.createNestApplication<INestApplication<App>>({ logger: false });
  configureApp(app);
  await app.init();
  return app;
}

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

beforeEach(() => {
  const capture = (m: unknown) => {
    logged.push(String(m));
  };
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'error').mockImplementation(capture);
});

describe('F12 kitchen (e2e)', () => {
  let app: INestApplication<App>;
  let db: FakeKitchenDb;
  let orderId: string;
  let orderNumber: number;
  const http = () => request(app.getHttpServer());

  beforeEach(async () => {
    logged.length = 0;
    db = createFakeKitchenDb({
      tables: [TABLE],
      users: [COOK_ID, COOK_2_ID],
      ingredients: [kitchenIngredient({ id: CHEESE, name: 'Mozzarella', unit: 'G', stock: '500.000' })],
    });
    const order = db.addOrder({
      tableId: TABLE.id,
      items: [{ name: 'Pizza', quantity: 2, instructions: '<script>alert(1)</script> no onion' }],
      requirements: [{ ingredientId: CHEESE, quantity: '300.000' }],
    });
    orderId = order.id;
    orderNumber = order.orderNumber;
    app = await createApp(combinedDb(db));
  });

  afterEach(async () => {
    await app.close();
  });

  async function login(email: string): Promise<string> {
    const res = await http()
      .post('/api/v1/auth/login')
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD })
      .expect(200);
    const cookies = res.headers['set-cookie'] as unknown as string[];
    return cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.split(';')[0] ?? '';
  }
  const accept = (cookie: string, id = orderId, body: object = {}, origin: string | null = ORIGIN) => {
    let r = http().post(`/api/v1/orders/${id}/start-preparing`).set('Cookie', cookie);
    if (origin !== null) r = r.set('Origin', origin);
    return r.send(body);
  };
  const unchanged = () => {
    expect(db.state.orders.find((o) => o.id === orderId)?.status).toBe('PENDING');
    expect(db.state.ingredients[0]).toMatchObject({ stock: '500.000', stockVersion: 0n });
    expect(db.state.movements).toHaveLength(0);
  };

  it('401 without a session on both routes; nothing changes', async () => {
    expect((await http().get('/api/v1/kitchen/orders')).status).toBe(401);
    expect((await accept('')).status).toBe(401);
    unchanged();
  });

  it('403 for OWNER and WAITER on both routes (D2); nothing changes', async () => {
    for (const email of ['owner@example.com', 'waiter@example.com']) {
      const cookie = await login(email);
      expect((await http().get('/api/v1/kitchen/orders').set('Cookie', cookie)).status).toBe(403);
      expect((await accept(cookie)).status).toBe(403);
    }
    unchanged();
    expect(logged.join('\n')).not.toContain('kitchen_order_accepted');
  });

  it('kitchen queue: 200, no-store, D7 fields only, notes returned as plain JSON text', async () => {
    const cookie = await login('cook@example.com');
    const res = await http().get('/api/v1/kitchen/orders').set('Cookie', cookie).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      orders: [
        {
          id: orderId,
          orderNumber,
          status: 'PENDING',
          table: { number: 4, label: 'Patio' },
          items: [{ name: 'Pizza', quantity: 2, instructions: '<script>alert(1)</script> no onion', imageUrl: null }],
          createdAt: expect.any(String) as unknown,
          acceptedAt: null,
          readyAt: null,
        },
      ],
    });
    expect(JSON.stringify(res.body)).not.toMatch(/price|subtotal|payment|tracking|hash|stock|acceptedBy/i);
  });

  it('accept: 200 PREPARING with exactly one deduction; same-cook retry is a 200 replay (D5)', async () => {
    const cookie = await login('cook@example.com');
    const first = await accept(cookie).expect(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body).toMatchObject({ replayed: false, order: { id: orderId, status: 'PREPARING' } });
    expect(typeof first.body.order.acceptedAt).toBe('string');
    expect(JSON.stringify(first.body)).not.toMatch(/price|stock|acceptedBy|hash/i);
    const retry = await accept(cookie, orderId.toUpperCase()).expect(200);
    expect(retry.body).toMatchObject({ replayed: true, order: { status: 'PREPARING' } });
    expect(db.state.ingredients[0]).toMatchObject({ stock: '200.000', stockVersion: 1n });
    expect(db.state.movements).toEqual([
      expect.objectContaining({ type: 'STOCK_OUT', orderId, quantityDelta: '-300.000', actorId: COOK_ID }),
    ]);
    expect(db.state.orders[0]).toMatchObject({ acceptedById: COOK_ID });
    const queue = await http().get('/api/v1/kitchen/orders').set('Cookie', cookie).expect(200);
    expect(queue.body).toEqual({ orders: [] });
    expect(logged.join('\n')).not.toMatch(/script|no onion|sid=|Cookie/i);
  });

  it('another cook after acceptance gets 409; concurrent accepts deduct once', async () => {
    const cook = await login('cook@example.com');
    const cook2 = await login('cook2@example.com');
    const results = await Promise.all([accept(cook), accept(cook2), accept(cook2)]);
    const statuses = results.map((r) => r.status);
    const fresh = results.filter((r) => r.status === 200 && r.body.replayed === false);
    expect(fresh).toHaveLength(1);
    expect(statuses.every((s) => s === 200 || s === 409)).toBe(true);
    expect(db.state.movements).toHaveLength(1);
    expect(db.state.ingredients[0]?.stock).toBe('200.000');
    const late = await accept(db.state.orders[0]?.acceptedById === COOK_ID ? cook2 : cook);
    expect(late.status).toBe(409);
    expect(late.body.message).toBe(`Order #${String(orderNumber)} was already accepted by another cook.`);
  });

  it('insufficient stock: 409 with an actionable message; order stays PENDING, nothing is written', async () => {
    const cheese = db.state.ingredients[0];
    if (cheese) cheese.stock = '120.000';
    const cookie = await login('cook@example.com');
    const res = await accept(cookie).expect(409);
    expect(res.body.message).toBe(
      `Not enough stock to start order #${String(orderNumber)}: Mozzarella (need 300 g, have 120 g). Ask the owner to restock.`,
    );
    expect(db.state.orders[0]?.status).toBe('PENDING');
    expect(db.state.ingredients[0]).toMatchObject({ stock: '120.000', stockVersion: 0n });
    expect(db.state.movements).toHaveLength(0);
  });

  it('validation and CSRF: bad UUID 400, any body field 400, missing/foreign Origin 403, unknown order 404', async () => {
    const cookie = await login('cook@example.com');
    expect((await accept(cookie, 'not-a-uuid')).status).toBe(400);
    const tampered = await accept(cookie, orderId, { status: 'READY', acceptedById: OWNER_ID, quantity: 0 });
    expect(tampered.status).toBe(400);
    expect(tampered.body.message).toBe('This action does not accept any request body fields.');
    expect((await accept(cookie, orderId, {}, null)).status).toBe(403);
    expect((await accept(cookie, orderId, {}, 'https://evil.example')).status).toBe(403);
    const missing = await accept(cookie, '0190a000-0000-7000-8000-0000000000ff');
    expect(missing.status).toBe(404);
    expect(missing.body.message).toBe('Order not found.');
    unchanged();
  });

  it('no other verbs exist on the new routes', async () => {
    const cookie = await login('cook@example.com');
    expect((await http().post('/api/v1/kitchen/orders').set('Cookie', cookie).set('Origin', ORIGIN)).status).toBe(404);
    expect((await http().get(`/api/v1/orders/${orderId}/start-preparing`).set('Cookie', cookie)).status).toBe(404);
    unchanged();
  });

  describe('F13 mark ready and kitchen lists', () => {
    const ready = (cookie: string, id = orderId, body: object = {}, origin: string | null = ORIGIN) => {
      let r = http().post(`/api/v1/orders/${id}/mark-ready`).set('Cookie', cookie);
      if (origin !== null) r = r.set('Origin', origin);
      return r.send(body);
    };
    const list = (cookie: string, query: string) => http().get(`/api/v1/kitchen/orders${query}`).set('Cookie', cookie);
    const row = () => db.state.orders.find((o) => o.id === orderId);

    it('401 without a session, 403 for OWNER and WAITER; the order stays PREPARING', async () => {
      await accept(await login('cook@example.com')).expect(200);
      expect((await ready('')).status).toBe(401);
      for (const email of ['owner@example.com', 'waiter@example.com']) {
        const cookie = await login(email);
        expect((await ready(cookie)).status).toBe(403);
        expect((await list(cookie, '?status=READY')).status).toBe(403);
      }
      expect(row()).toMatchObject({ status: 'PREPARING', readyById: null, readyAt: null });
    });

    it('PREPARING -> READY: 200, lists move, stock unchanged, retry replays, another cook 409', async () => {
      const cook = await login('cook@example.com');
      const cook2 = await login('cook2@example.com');
      await accept(cook).expect(200);
      expect((await list(cook, '?status=PREPARING').expect(200)).body.orders).toHaveLength(1);
      const stock = { ...db.state.ingredients[0] };

      const first = await ready(cook2).expect(200);
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.body).toMatchObject({ replayed: false, order: { id: orderId, status: 'READY' } });
      expect(typeof first.body.order.readyAt).toBe('string');
      expect(JSON.stringify(first.body)).not.toMatch(/price|subtotal|payment|stock|hash|ById/i);
      expect((await ready(cook2).expect(200)).body.replayed).toBe(true);
      const other = await ready(cook);
      expect(other.status).toBe(409);
      expect(other.body.message).toBe(`Order #${String(orderNumber)} was already marked ready.`);

      expect(row()).toMatchObject({ status: 'READY', acceptedById: COOK_ID, readyById: COOK_2_ID, version: 2 });
      expect(db.state.ingredients[0]).toEqual(stock);
      expect(db.state.movements).toHaveLength(1);
      expect((await list(cook, '?status=PREPARING').expect(200)).body).toEqual({ orders: [] });
      expect((await list(cook, '?status=READY').expect(200)).body.orders).toHaveLength(1);
      expect(logged.join('\n')).toContain('kitchen_order_ready');
      expect(logged.join('\n')).not.toMatch(/script|no onion|sid=|Cookie/i);
    });

    it('a PENDING order cannot skip to READY (409)', async () => {
      const res = await ready(await login('cook@example.com'));
      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/has not been started yet/);
      unchanged();
    });

    it('validation and CSRF on mark-ready: bad UUID 400, body field 400, Origin 403, unknown order 404', async () => {
      const cookie = await login('cook@example.com');
      expect((await ready(cookie, 'x')).status).toBe(400);
      expect((await ready(cookie, orderId, { status: 'SERVED', readyById: OWNER_ID })).status).toBe(400);
      expect((await ready(cookie, orderId, {}, null)).status).toBe(403);
      expect((await ready(cookie, orderId, {}, 'https://evil.example')).status).toBe(403);
      expect((await ready(cookie, '0190a000-0000-7000-8000-0000000000ff')).status).toBe(404);
      unchanged();
    });

    it.each(['?status=SERVED', '?status=', '?status=PENDING&status=READY', "?status=READY'--", '?limit=5'])(
      'rejects the list query %s with 400',
      async (query) => {
        expect((await list(await login('cook@example.com'), query)).status).toBe(400);
      },
    );
  });
});
