/**
 * F21 owner order cancellation e2e: the real AppModule (throttling, Origin/CSRF, session auth, RBAC, ValidationPipe,
 * exception filter) with an in-memory staff fake and a recording stub for OrderCancelService. The service's state and
 * concurrency rules are covered by src/orders/order-cancel.service.spec.ts and the restaurant_test live suite. The e2e
 * global throttle allows 5 requests per route per test, so cases are split.
 */
import { ConflictException, type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { SESSION_COOKIE } from '../src/auth/auth.constants.js';
import { hashPassword } from '../src/auth/password.js';
import { normalizeCancelReason, OrderCancelService } from '../src/orders/order-cancel.service.js';
import { CANCEL_THROTTLE } from '../src/orders/order-views.controller.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { createFakeStaffDb, fakeUser } from './support/fake-staff-db.js';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct horse battery staple';
const OWNER_ID = '0190a000-0000-7000-8000-000000000001';
const COOK_ID = '0190a000-0000-7000-8000-000000000002';
const WAITER_ID = '0190a000-0000-7000-8000-000000000003';
const ORDER_ID = '0190a000-0000-7000-8000-0000000000d1';
const TAKEN_ID = '0190a000-0000-7000-8000-0000000000d2';
let passwordHash: string;

interface Call {
  id: string;
  body: unknown;
  actorId: string;
  requestId?: string;
}
const calls: Call[] = [];
const stub = {
  cancel: (id: string, body: { reason: string }, actorId: string, requestId?: string) => {
    calls.push({ id, body, actorId, requestId });
    const reason = normalizeCancelReason(body.reason); // the real validation, so 400s match the service
    if (id === TAKEN_ID) return Promise.reject(new ConflictException('Order #42 has already been accepted.'));
    return Promise.resolve({ order: { id, status: 'CANCELLED', cancelReason: reason }, replayed: false });
  },
};

let app: INestApplication<App>;
const http = () => request(app.getHttpServer());

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

beforeEach(async () => {
  calls.length = 0;
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  const active = { isActive: true, passwordHash, activatedAt: new Date('2026-11-02T09:00:00Z') };
  const staff = createFakeStaffDb([
    fakeUser({ id: OWNER_ID, role: 'OWNER', email: 'owner@example.com', ...active }),
    fakeUser({ id: COOK_ID, role: 'KITCHEN_STAFF', email: 'cook@example.com', ...active }),
    fakeUser({ id: WAITER_ID, role: 'WAITER', email: 'waiter@example.com', ...active }),
  ]);
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(staff)
    .overrideProvider(OrderCancelService)
    .useValue(stub)
    .compile();
  app = moduleRef.createNestApplication<INestApplication<App>>({ logger: false });
  configureApp(app);
  await app.init();
});
afterEach(async () => {
  await app.close();
});

async function login(email: string): Promise<string> {
  const res = await http().post('/api/v1/auth/login').set('Origin', ORIGIN).send({ email, password: PASSWORD }).expect(200);
  const cookies = res.headers['set-cookie'] as unknown as string[];
  return cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.split(';')[0] ?? '';
}
const cancel = (cookie: string, body: unknown = { reason: 'Customer left' }, id = ORDER_ID) =>
  http().post(`/api/v1/orders/${id}/cancel`).set('Cookie', cookie).set('Origin', ORIGIN).send(body as object);

describe('F21 POST /api/v1/orders/:id/cancel (e2e)', () => {
  it('401 without a session; the service is never called', async () => {
    const res = await cancel('');
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('403 for kitchen staff and waiters', async () => {
    expect((await cancel(await login('cook@example.com'))).status).toBe(403);
    expect((await cancel(await login('waiter@example.com'))).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('owner: 200 with no-store; actor from the session, request id passed, reason normalised', async () => {
    const res = await cancel(await login('owner@example.com'), { reason: '  Customer   left ' });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ order: { id: ORDER_ID, status: 'CANCELLED', cancelReason: 'Customer left' }, replayed: false });
    expect(calls).toEqual([
      { id: ORDER_ID, body: { reason: '  Customer   left ' }, actorId: OWNER_ID, requestId: expect.any(String) as unknown },
    ]);
  });

  it('403 without Origin or with a foreign Origin (CSRF), before the service', async () => {
    const cookie = await login('owner@example.com');
    const path = `/api/v1/orders/${ORDER_ID}/cancel`;
    expect((await http().post(path).set('Cookie', cookie).send({ reason: 'Customer left' })).status).toBe(403);
    const foreign = await http()
      .post(path)
      .set('Cookie', cookie)
      .set('Origin', 'https://evil.example')
      .send({ reason: 'Customer left' });
    expect(foreign.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('400 for a non-UUID id, unknown fields (actor, status, time) and a missing reason', async () => {
    const cookie = await login('owner@example.com');
    expect((await cancel(cookie, { reason: 'Customer left' }, 'not-a-uuid')).status).toBe(400);
    expect((await cancel(cookie, { reason: 'Customer left', cancelledById: COOK_ID })).status).toBe(400);
    expect((await cancel(cookie, { reason: 'Customer left', status: 'PENDING' })).status).toBe(400);
    expect((await cancel(cookie, {})).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('400 for invalid reasons (short, control characters, non-string, oversized) with the safe error shape', async () => {
    const cookie = await login('owner@example.com');
    const short = await cancel(cookie, { reason: ' ab ' });
    expect(short.status).toBe(400);
    expect(short.body).toMatchObject({ statusCode: 400 });
    expect(JSON.stringify(short.body)).not.toMatch(/stack|prisma|at \w+ \(/i);
    expect((await cancel(cookie, { reason: 'bad\u0007reason' })).status).toBe(400);
    expect((await cancel(cookie, { reason: 12345 })).status).toBe(400);
    expect((await cancel(cookie, { reason: 'x'.repeat(1201) })).status).toBe(400);
  });

  it('409 from the service is returned as a safe conflict body', async () => {
    const res = await cancel(await login('owner@example.com'), undefined, TAKEN_ID);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ statusCode: 409, message: 'Order #42 has already been accepted.' });
  });

  it(`cancellations are throttled at ${String(CANCEL_THROTTLE.limit)} per minute`, async () => {
    const cookie = await login('owner@example.com');
    for (let i = 0; i < CANCEL_THROTTLE.limit; i += 1) expect((await cancel(cookie)).status).toBe(200);
    expect((await cancel(cookie)).status).toBe(429);
    expect(calls).toHaveLength(CANCEL_THROTTLE.limit);
  });
});
