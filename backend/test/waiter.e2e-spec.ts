/**
 * F14 waiter e2e: the real AppModule (global throttling, CORS, Origin/CSRF, session auth, RBAC, ValidationPipe,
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
const WAITER_2_ID = '0190a000-0000-7000-8000-000000000005';
const UNKNOWN_ID = '0190a000-0000-7000-8000-0000000000ff';
const TABLE = { id: '0190a000-0000-7000-8000-0000000000a1', number: 4, label: 'Patio' };
const CHEESE = '0190a000-0000-7000-8000-0000000000c2';
const NOTE = '<script>alert(1)</script> no onion';
let passwordHash: string;
const logged: string[] = [];

function combinedDb(kitchen: FakeKitchenDb) {
  const active = { isActive: true, passwordHash, activatedAt: new Date('2026-11-02T09:00:00Z') };
  const staff = createFakeStaffDb([
    fakeUser({ id: OWNER_ID, role: 'OWNER', email: 'owner@example.com', ...active }),
    fakeUser({ id: COOK_ID, role: 'KITCHEN_STAFF', email: 'cook@example.com', ...active }),
    fakeUser({ id: WAITER_ID, role: 'WAITER', email: 'waiter@example.com', ...active }),
    fakeUser({ id: WAITER_2_ID, role: 'WAITER', email: 'waiter2@example.com', ...active }),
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

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

beforeEach(() => {
  logged.length = 0;
  const capture = (m: unknown) => {
    logged.push(String(m));
  };
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'error').mockImplementation(capture);
});

describe('F14 waiter (e2e)', () => {
  let app: INestApplication<App>;
  let db: FakeKitchenDb;
  let orderId: string;
  let orderNumber: number;
  const http = () => request(app.getHttpServer());
  const order = () => db.state.orders.find((o) => o.id === orderId);

  beforeEach(async () => {
    db = createFakeKitchenDb({
      tables: [TABLE],
      users: [COOK_ID, WAITER_ID, WAITER_2_ID],
      ingredients: [kitchenIngredient({ id: CHEESE, name: 'Mozzarella', stock: '500.000', stockVersion: 2n })],
    });
    const created = db.addOrder({
      tableId: TABLE.id,
      items: [{ name: 'Pizza', quantity: 2, instructions: NOTE }],
      requirements: [{ ingredientId: CHEESE, quantity: '300.000' }],
    });
    const at = new Date('2026-12-22T12:00:00Z');
    Object.assign(created, {
      status: 'READY',
      acceptedById: COOK_ID,
      acceptedAt: at,
      inventoryDeductedAt: at,
      readyById: COOK_ID,
      readyAt: new Date('2026-12-22T12:10:00Z'),
      version: 2,
    });
    orderId = created.id;
    orderNumber = created.orderNumber;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(combinedDb(db))
      .compile();
    app = moduleRef.createNestApplication<INestApplication<App>>({ logger: false });
    configureApp(app);
    await app.init();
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
  const list = (cookie: string) => http().get('/api/v1/waiter/ready-orders').set('Cookie', cookie);
  const serve = (cookie: string, id = orderId, body: object = {}, origin: string | null = ORIGIN) => {
    let r = http().post(`/api/v1/orders/${id}/mark-served`).set('Cookie', cookie);
    if (origin !== null) r = r.set('Origin', origin);
    return r.send(body);
  };
  const unchanged = () => {
    expect(order()).toMatchObject({ status: 'READY', servedById: null, servedAt: null, version: 2 });
  };

  it('401 without a session on both routes; nothing changes', async () => {
    expect((await list('')).status).toBe(401);
    expect((await serve('')).status).toBe(401);
    unchanged();
  });

  it('403 for OWNER and KITCHEN_STAFF on both routes; nothing changes', async () => {
    for (const email of ['owner@example.com', 'cook@example.com']) {
      const cookie = await login(email);
      expect((await list(cookie)).status).toBe(403);
      expect((await serve(cookie)).status).toBe(403);
    }
    unchanged();
  });

  it('a waiter still cannot use the kitchen routes', async () => {
    const cookie = await login('waiter@example.com');
    expect((await http().get('/api/v1/kitchen/orders?status=READY').set('Cookie', cookie)).status).toBe(403);
    const ready = await http()
      .post(`/api/v1/orders/${orderId}/mark-ready`)
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .send({});
    expect(ready.status).toBe(403);
    unchanged();
  });

  it('ready orders: 200, no-store, exactly the approved fields, notes as plain JSON text', async () => {
    const res = await list(await login('waiter@example.com')).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      orders: [
        {
          id: orderId,
          orderNumber,
          status: 'READY',
          table: { number: 4, label: 'Patio' },
          items: [{ name: 'Pizza', quantity: 2, instructions: NOTE, imageUrl: null }],
          readyAt: '2026-12-22T12:10:00.000Z',
        },
      ],
      hasMore: false,
    });
  });

  it('serve: 200 SERVED, retry replays, another waiter 409; stock, movements and payment untouched', async () => {
    const waiter = await login('waiter@example.com');
    const waiter2 = await login('waiter2@example.com');
    const stock = { ...db.state.ingredients[0] };

    const first = await serve(waiter).expect(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body).toMatchObject({ replayed: false, order: { id: orderId, status: 'SERVED' } });
    expect(JSON.stringify(first.body)).not.toMatch(/price|subtotal|payment|stock|requirement|hash|token|ById/i);
    const served = { ...order() };
    expect(served).toMatchObject({ servedById: WAITER_ID, version: 3, paymentStatus: 'UNPAID' });

    expect((await serve(waiter, orderId.toUpperCase()).expect(200)).body.replayed).toBe(true);
    const other = await serve(waiter2);
    expect(other.status).toBe(409);
    expect(other.body.message).toBe(`Order #${String(orderNumber)} was already served by another waiter.`);

    expect(order()).toEqual(served);
    expect(db.state.ingredients[0]).toEqual(stock);
    expect(db.state.movements).toHaveLength(0);
    expect((await list(waiter).expect(200)).body).toEqual({ orders: [], hasMore: false });
    const audit = logged.filter((l) => l.startsWith('waiter_order_served'));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatch(new RegExp(`^waiter_order_served order=${orderId} actor=${WAITER_ID} \\[[\\w-]+\\]$`));
    expect(logged.join('\n')).not.toMatch(/script|no onion|sid=|Cookie/i);
  });

  it('the kitchen READY list no longer returns a served order', async () => {
    await serve(await login('waiter@example.com')).expect(200);
    const res = await http()
      .get('/api/v1/kitchen/orders?status=READY')
      .set('Cookie', await login('cook@example.com'))
      .expect(200);
    expect(res.body).toEqual({ orders: [] });
  });

  it('concurrent requests by two waiters: one transition', async () => {
    const [a, b] = [await login('waiter@example.com'), await login('waiter2@example.com')];
    const results = await Promise.all([serve(a), serve(b), serve(b), serve(a)]);
    expect(results.filter((r) => r.status === 200 && r.body.replayed === false)).toHaveLength(1);
    expect(results.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    expect(order()?.version).toBe(3);
  });

  it.each(['PENDING', 'PREPARING', 'CANCELLED'] as const)('%s cannot become SERVED (409)', async (status) => {
    const row = order();
    if (row) row.status = status;
    expect((await serve(await login('waiter@example.com'))).status).toBe(409);
    expect(order()).toMatchObject({ status, servedById: null, version: 2 });
  });

  it('validation and CSRF: bad UUID 400, body fields 400, missing/foreign Origin 403, unknown order 404', async () => {
    const cookie = await login('waiter@example.com');
    expect((await serve(cookie, "x' OR 1=1--")).status).toBe(400);
    const tampered = await serve(cookie, orderId, { servedById: OWNER_ID, paymentStatus: 'PAID', status: 'PENDING' });
    expect(tampered.status).toBe(400);
    expect(tampered.body.message).toBe('This action does not accept any request body fields.');
    expect((await serve(cookie, orderId, {}, null)).status).toBe(403);
    expect((await serve(cookie, orderId, {}, 'https://evil.example')).status).toBe(403);
    unchanged();
  });

  it('unknown order 404 and lock timeout 503, both with safe messages', async () => {
    const cookie = await login('waiter@example.com');
    const missing = await serve(cookie, UNKNOWN_ID);
    expect(missing.status).toBe(404);
    expect(missing.body.message).toBe('Order not found.');
    // The hook fails the next transaction; the session check of a signed-in request does not open one.
    db.hooks.failNextTransaction = Object.assign(new Error('SELECT secret FROM orders'), { code: 'P2028' });
    const busy = await serve(cookie);
    expect(busy.status).toBe(503);
    expect(JSON.stringify(busy.body)).not.toMatch(/SELECT|P2028|secret/);
    unchanged();
  });
});
