/**
 * F16 billing e2e: the real AppModule (throttling, CORS, Origin/CSRF, session auth, RBAC, ValidationPipe, exception
 * filter) with in-memory fakes. No database or credentials are needed. The e2e global throttle allows 5 requests per
 * route per test, so cases are split.
 */
import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { SESSION_COOKIE } from '../src/auth/auth.constants.js';
import { hashPassword } from '../src/auth/password.js';
import { PAYMENT_THROTTLE } from '../src/billing/billing.controller.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { createFakeBillingDb, type FakeBillingDb, type FakeBillingOrder } from './support/fake-billing-db.js';
import { createFakeStaffDb, fakeUser } from './support/fake-staff-db.js';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct horse battery staple';
const OWNER_ID = '0190a000-0000-7000-8000-000000000001';
const COOK_ID = '0190a000-0000-7000-8000-000000000002';
const WAITER_ID = '0190a000-0000-7000-8000-000000000003';
const UNKNOWN_ID = '0190a000-0000-7000-8000-0000000000ff';
let passwordHash: string;
const logged: string[] = [];

function combinedDb(billing: FakeBillingDb) {
  const active = { isActive: true, passwordHash, activatedAt: new Date('2026-11-02T09:00:00Z') };
  const staff = createFakeStaffDb([
    fakeUser({ id: OWNER_ID, role: 'OWNER', email: 'owner@example.com', ...active }),
    fakeUser({ id: COOK_ID, role: 'KITCHEN_STAFF', email: 'cook@example.com', ...active }),
    fakeUser({ id: WAITER_ID, role: 'WAITER', email: 'waiter@example.com', ...active }),
  ]);
  const staffTransaction = staff.$transaction.bind(staff);
  const { order, payment, $executeRaw, $queryRaw } = billing;
  return Object.assign(staff, {
    order,
    payment,
    $executeRaw,
    $queryRaw,
    $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      billing.$transaction(() => staffTransaction(() => fn({ ...staff, ...billing.txClient }))),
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

describe('F16 billing (e2e)', () => {
  let app: INestApplication<App>;
  let db: FakeBillingDb;
  let order: FakeBillingOrder;
  const http = () => request(app.getHttpServer());
  const current = () => db.state.orders.find((o) => o.id === order.id);

  beforeEach(async () => {
    db = createFakeBillingDb({ [OWNER_ID]: 'The Owner' });
    order = db.add();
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

  async function login(email = 'owner@example.com'): Promise<string> {
    const res = await http()
      .post('/api/v1/auth/login')
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD })
      .expect(200);
    const cookies = res.headers['set-cookie'] as unknown as string[];
    return cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.split(';')[0] ?? '';
  }
  const list = (cookie: string, query = '') => http().get(`/api/v1/billing/orders${query}`).set('Cookie', cookie);
  const bill = (cookie: string, id = order.id) => http().get(`/api/v1/orders/${id}/bill`).set('Cookie', cookie);
  const pay = (cookie: string, body: object = {}, id = order.id, origin: string | null = ORIGIN) => {
    let r = http().post(`/api/v1/orders/${id}/payments`).set('Cookie', cookie);
    if (origin !== null) r = r.set('Origin', origin);
    return r.send(body);
  };
  const unpaid = () => {
    expect(current()).toMatchObject({ status: 'SERVED', paymentStatus: 'UNPAID', version: 3 });
    expect(db.state.payments).toHaveLength(0);
  };

  it('401 without a session on all three routes; nothing changes', async () => {
    for (const res of [await list(''), await bill(''), await pay('')]) expect(res.status).toBe(401);
    unpaid();
  });

  it.each(['cook@example.com', 'waiter@example.com'])('403 for %s on all three routes', async (email) => {
    const cookie = await login(email);
    for (const res of [await list(cookie), await bill(cookie), await pay(cookie)]) {
      expect(res.status).toBe(403);
      expect(JSON.stringify(res.body)).not.toMatch(/2401|Pizza/);
    }
    unpaid();
  });

  it('a SERVED order is listed as UNPAID with exactly the approved fields', async () => {
    const cookie = await login();
    const listed = await list(cookie).expect(200);
    expect(listed.headers['cache-control']).toBe('no-store');
    expect(listed.body).toEqual({
      orders: [
        {
          id: order.id,
          orderNumber: 101,
          paymentStatus: 'UNPAID',
          table: { number: 4, label: 'Patio' },
          itemCount: 2,
          subtotal: '2401.00',
          servedAt: '2026-12-24T06:00:00.000Z',
          payment: null,
        },
      ],
      nextCursor: null,
    });
    const detail = await bill(cookie).expect(200);
    expect(detail.headers['cache-control']).toBe('no-store');
    expect(detail.body).toMatchObject({ payable: true, paymentStatus: 'UNPAID', payment: null });
    expect(JSON.stringify([listed.body, detail.body])).not.toMatch(/secret|hash|token|ById/i);
  });

  it('payment: 200, moves from unpaid to paid; retry replays; a different payment is 409', async () => {
    const cookie = await login();
    const body = { discount: '100.50', discountReason: '<b>Cold</b> food' };
    const first = await pay(cookie, body).expect(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body).toMatchObject({
      replayed: false,
      bill: {
        status: 'SERVED',
        paymentStatus: 'PAID',
        payable: false,
        subtotal: '2401.00',
        payment: {
          method: 'CASH',
          discount: '100.50',
          discountReason: '<b>Cold</b> food',
          total: '2300.50',
          recordedBy: 'The Owner',
        },
      },
    });
    expect((await pay(cookie, body).expect(200)).body).toEqual({ ...first.body, replayed: true });
    const second = await pay(cookie, {});
    expect(second.status).toBe(409);
    expect(second.body.message).toBe('Order #101 is already paid. No second payment was recorded.');
    expect(db.state.payments).toHaveLength(1);
    expect(current()?.version).toBe(4);
    expect((await list(cookie)).body.orders).toEqual([]);
    expect((await list(cookie, '?payment=PAID')).body.orders).toHaveLength(1);
    expect(logged.filter((l) => l.startsWith('billing_payment_recorded'))).toHaveLength(1);
    expect(logged.join('\n')).not.toMatch(/Cold|sid=|Cookie/);
  });

  it('concurrent payments record one payment', async () => {
    const cookie = await login();
    const reason = { discountReason: 'x' };
    const results = await Promise.all([
      pay(cookie),
      pay(cookie, { discount: '1', ...reason }),
      pay(cookie),
      pay(cookie, { discount: '2', ...reason }),
    ]);
    expect(results.filter((r) => r.status === 200 && r.body.replayed === false)).toHaveLength(1);
    expect(results.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    expect(db.state.payments).toHaveLength(1);
  });

  it.each([
    { total: '1.00' },
    { subtotal: '1.00' },
    { paymentStatus: 'PAID' },
    { recordedById: WAITER_ID },
    { paidAt: '2020-01-01T00:00:00Z' },
    { method: 'CARD' },
    { discount: 5, discountReason: 'x' },
    { discount: '-5', discountReason: 'x' },
    { discount: '1e3', discountReason: 'x' },
    { discount: '1.005', discountReason: 'x' },
    { discount: '2401.01', discountReason: 'x' },
    { discount: null },
    { discount: '5' },
    { discount: '5', discountReason: { $ne: '' } },
    { discountReason: 'x' },
  ])('400 for body %j; nothing changes', async (body) => {
    expect((await pay(await login(), body)).status).toBe(400);
    unpaid();
  });

  it.each(['PENDING', 'PREPARING', 'READY', 'CANCELLED'] as const)('%s orders cannot be paid (409)', async (status) => {
    const other = db.add(status);
    expect((await pay(await login(), {}, other.id)).status).toBe(409);
    expect(db.state.payments).toHaveLength(0);
  });

  it('bad UUID 400, unknown order 404, missing or foreign Origin 403', async () => {
    const cookie = await login();
    expect((await pay(cookie, {}, "x' OR 1=1--")).status).toBe(400);
    expect((await pay(cookie, {}, UNKNOWN_ID)).status).toBe(404);
    expect((await pay(cookie, {}, order.id, null)).status).toBe(403);
    expect((await pay(cookie, {}, order.id, 'https://evil.example')).status).toBe(403);
    expect((await bill(cookie, 'nope')).status).toBe(400);
    expect((await bill(cookie, UNKNOWN_ID)).status).toBe(404);
    unpaid();
  });

  it.each([
    '?payment=ALL',
    '?limit=0',
    '?limit=101',
    '?cursor=1%20OR%201=1',
    '?status=READY',
    '?payment=PAID&payment=PAID',
  ])('list %s is 400', async (query) => {
    expect((await list(await login(), query)).status).toBe(400);
  });

  it('payments cannot be changed or deleted through the API, and 503 is safe', async () => {
    const cookie = await login();
    const path = `/api/v1/orders/${order.id}/payments`;
    for (const call of [http().delete(path), http().patch(path), http().put(path)]) {
      expect((await call.set('Cookie', cookie).set('Origin', ORIGIN)).status).toBe(404);
    }
    db.hooks.failNextTransaction = Object.assign(new Error('SELECT secret FROM orders'), { code: 'P2028' });
    const busy = await pay(cookie);
    expect(busy.status).toBe(503);
    expect(JSON.stringify(busy.body)).not.toMatch(/SELECT|P2028|secret/);
    unpaid();
  });

  it(`payment requests are throttled at ${String(PAYMENT_THROTTLE.limit)} per minute`, async () => {
    const cookie = await login();
    for (let i = 0; i < PAYMENT_THROTTLE.limit; i += 1) expect((await pay(cookie)).status).toBe(200);
    expect((await pay(cookie)).status).toBe(429);
    expect(db.state.payments).toHaveLength(1);
  });
});
