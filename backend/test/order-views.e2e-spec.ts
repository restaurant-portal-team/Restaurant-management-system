/**
 * F15 order views and guest tracking e2e: the real AppModule (throttling, Origin/CSRF, session auth, RBAC,
 * ValidationPipe, exception filter) with in-memory fakes. No database or credentials are needed. The e2e global
 * throttle allows 5 requests per route per test, so cases are split.
 */
import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { SESSION_COOKIE } from '../src/auth/auth.constants.js';
import { hashPassword } from '../src/auth/password.js';
import { TRACK_ORDERS_THROTTLE } from '../src/orders/orders.controller.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { createFakeOrderDb, type FakeOrderDb, fakeOrderTable } from './support/fake-order-db.js';
import { createFakeOrderViewsDb, type FakeOrderViewsDb } from './support/fake-order-views-db.js';
import { createFakeStaffDb, fakeUser } from './support/fake-staff-db.js';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct horse battery staple';
const OWNER_ID = '0190a000-0000-7000-8000-000000000001';
const COOK_ID = '0190a000-0000-7000-8000-000000000002';
const WAITER_ID = '0190a000-0000-7000-8000-000000000003';
const UNKNOWN_ID = '0190a000-0000-7000-8000-0000000000ff';
const NOTE = '<script>alert(1)</script> no onion';
const newToken = (): string => randomBytes(32).toString('base64url');
const logged: string[] = [];
let passwordHash: string;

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
  logged.length = 0;
  const capture = (m: unknown) => {
    logged.push(String(m));
  };
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'error').mockImplementation(capture);
});

describe('F15 staff order views (e2e)', () => {
  let app: INestApplication<App>;
  let db: FakeOrderViewsDb;
  let servedId: string;
  const http = () => request(app.getHttpServer());

  beforeEach(async () => {
    db = createFakeOrderViewsDb();
    db.add('PENDING', { note: NOTE });
    db.add('READY');
    servedId = db.add('SERVED', { servedById: WAITER_ID, note: NOTE }).id;
    const active = { isActive: true, passwordHash, activatedAt: new Date('2026-11-02T09:00:00Z') };
    const staff = createFakeStaffDb([
      fakeUser({ id: OWNER_ID, role: 'OWNER', email: 'owner@example.com', ...active }),
      fakeUser({ id: COOK_ID, role: 'KITCHEN_STAFF', email: 'cook@example.com', ...active }),
      fakeUser({ id: WAITER_ID, role: 'WAITER', email: 'waiter@example.com', ...active }),
    ]);
    app = await createApp(Object.assign(staff, { order: db.order }));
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
  const list = (cookie: string, query = '') => http().get(`/api/v1/orders${query}`).set('Cookie', cookie);
  const detail = (cookie: string, id = servedId) => http().get(`/api/v1/orders/${id}`).set('Cookie', cookie);
  const statuses = (body: unknown) => (body as { orders: { status: string }[] }).orders.map((o) => o.status);

  it('401 without a session on both staff routes (they do not inherit the public guest controller)', async () => {
    expect((await list('')).status).toBe(401);
    expect((await detail('')).status).toBe(401);
    expect(db.queries).toHaveLength(0);
  });

  it('owner: every order with prices, no-store; detail with the timeline; notes unchanged as data', async () => {
    const cookie = await login('owner@example.com');
    const res = await list(cookie);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(statuses(res.body)).toEqual(['SERVED', 'READY', 'PENDING']);
    expect((res.body as { nextCursor: unknown }).nextCursor).toBeNull();
    const one = await detail(cookie);
    expect(one.status).toBe(200);
    expect(one.headers['cache-control']).toBe('no-store');
    expect(one.body).toMatchObject({ subtotal: '2401.00', items: [{ instructions: NOTE }] });
    expect(JSON.stringify([res.body, one.body])).not.toContain('secret');
  });

  it('kitchen: history only; other views, statuses and the detail are 403', async () => {
    const cookie = await login('cook@example.com');
    const res = await list(cookie);
    expect(statuses(res.body)).toEqual(['SERVED']);
    expect(JSON.stringify(res.body)).not.toMatch(/subtotal|[pP]rice|payment|servedBy|Name"/);
    expect((await list(cookie, '?view=all')).status).toBe(403);
    expect((await list(cookie, '?status=PENDING')).status).toBe(403);
    expect((await detail(cookie)).status).toBe(403);
    expect(logged.join()).toContain('order_view_refused role=KITCHEN_STAFF');
    expect(logged.join()).not.toContain(NOTE);
  });

  it('waiter: active by default, own served orders marked; all orders, search and detail are 403', async () => {
    const cookie = await login('waiter@example.com');
    expect(statuses((await list(cookie)).body)).toEqual(['PENDING', 'READY']);
    const served = await list(cookie, '?view=history');
    expect(served.body).toMatchObject({ orders: [{ status: 'SERVED', servedByMe: true }] });
    expect(JSON.stringify(served.body)).not.toMatch(/subtotal|[pP]rice|payment|Name"/);
    expect((await list(cookie, '?view=all')).status).toBe(403);
    expect((await list(cookie, '?orderNumber=101')).status).toBe(403);
    expect((await detail(cookie)).status).toBe(403);
  });

  it.each([
    ['?status=PAID', '?view=mine', '?limit=0', '?cursor=abc'],
    ['?role=OWNER', '?orderNumber=1%27%20OR%201=1', '?orderNumber=99999999999', '?status=READY&status=SERVED'],
  ])('400 for invalid, unknown or repeated parameters: %s %s %s %s', async (...queries) => {
    const cookie = await login('owner@example.com');
    for (const query of queries) expect((await list(cookie, query)).status, query).toBe(400);
    expect(db.queries).toHaveLength(0);
  });

  it('owner detail: 400 for a bad id, 404 for an unknown one', async () => {
    const cookie = await login('owner@example.com');
    expect((await detail(cookie, 'abc')).status).toBe(400);
    expect((await detail(cookie, UNKNOWN_ID)).status).toBe(404);
  });
});

describe('F15 guest tracking (e2e)', () => {
  let app: INestApplication<App>;
  let db: FakeOrderDb;
  const mine = newToken();
  const theirs = newToken();
  const http = () => request(app.getHttpServer());
  const track = (trackingTokens: unknown, extra: object = {}) =>
    http()
      .post('/api/v1/orders/track')
      .set('Origin', ORIGIN)
      .send({ trackingTokens, ...extra });

  beforeEach(async () => {
    const { table, token } = fakeOrderTable({ number: 4, label: 'Patio' });
    const dish = '0190b000-0000-7000-8000-0000000000d1';
    const category = '0190b000-0000-7000-8000-0000000000c1';
    const cheese = '0190b000-0000-7000-8000-0000000000a1';
    db = createFakeOrderDb({
      tables: [table],
      categories: [{ id: category, isActive: true }],
      dishes: [
        { id: dish, categoryId: category, name: 'Pizza', price: '1200.50', isAvailable: true, isArchived: false },
      ],
      ingredients: [{ id: cheese, stock: '1000.000' }],
      recipes: [{ menuItemId: dish, ingredientId: cheese, quantityPerDish: '150.000' }],
    });
    app = await createApp(db);
    for (const trackingToken of [mine, theirs]) {
      await http()
        .post('/api/v1/orders')
        .set('Origin', ORIGIN)
        .send({ tableToken: token, trackingToken, items: [{ menuItemId: dish, quantity: 1, instructions: NOTE }] })
        .expect(201);
    }
    logged.length = 0;
  });
  afterEach(async () => {
    await app.close();
  });

  it('returns only the order behind the token, with its current status, in the customer-safe view', async () => {
    const [first] = db.state.orders;
    if (first) first.status = 'READY';
    const res = await track([mine]);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const { orders } = res.body as { orders: Record<string, unknown>[] };
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ orderNumber: 101, status: 'READY', table: { number: 4, label: 'Patio' } });
    expect(Object.keys(orders[0] ?? {})).toEqual(['orderNumber', 'status', 'table', 'items', 'subtotal', 'createdAt']);
  });

  it('unknown, malformed and order-number "tokens" give the same empty answer; no token is logged', async () => {
    for (const tokens of [[newToken()], ['abc', '101'], ["' OR 1=1 --"]]) {
      const res = await track(tokens);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ orders: [] });
    }
    const both = await track([mine, theirs, mine]);
    expect((both.body as { orders: unknown[] }).orders).toHaveLength(2);
    for (const token of [mine, theirs]) expect(logged.join()).not.toContain(token);
  });

  it('400 for no tokens, too many, wrong types and extra fields; 403 without an allowed Origin', async () => {
    expect((await track([])).status).toBe(400);
    expect((await track(Array.from({ length: 11 }, newToken))).status).toBe(400);
    expect((await track([{ $ne: '' }])).status).toBe(400);
    expect((await track(mine)).status).toBe(400);
    expect((await track([mine], { orderNumber: 102 })).status).toBe(400);
    expect(
      (
        await http()
          .post('/api/v1/orders/track')
          .send({ trackingTokens: [mine] })
      ).status,
    ).toBe(403);
  });

  it(`is throttled at ${String(TRACK_ORDERS_THROTTLE.limit)} requests per minute per address (D7)`, async () => {
    for (let i = 0; i < TRACK_ORDERS_THROTTLE.limit; i += 1) expect((await track([mine])).status).toBe(200);
    expect((await track([mine])).status).toBe(429);
  }, 30_000);
});
