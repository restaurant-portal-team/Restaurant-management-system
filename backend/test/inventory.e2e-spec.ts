/**
 * F08 inventory e2e: the real AppModule (global throttling, CORS, Origin/CSRF, session auth, RBAC, ValidationPipe,
 * exception filter) with in-memory fakes. No database or credentials are needed.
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
import { createFakeInventoryDb, type FakeInventoryDb, stockIngredient } from './support/fake-inventory-db.js';
import { createFakeStaffDb, fakeUser } from './support/fake-staff-db.js';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct horse battery staple';
const OWNER_ID = '0190a000-0000-7000-8000-000000000001';
const FLOUR = '0190a000-0000-7000-8000-0000000000c1';
const KEY = '11111111-1111-4111-8111-111111111111';
let passwordHash: string;
const logged: string[] = [];

function combinedDb(inventory: FakeInventoryDb) {
  const active = { isActive: true, passwordHash, activatedAt: new Date('2026-11-02T09:00:00Z') };
  const staff = createFakeStaffDb([
    fakeUser({ id: OWNER_ID, role: 'OWNER', email: 'owner@example.com', ...active }),
    fakeUser({
      id: '0190a000-0000-7000-8000-000000000002',
      role: 'KITCHEN_STAFF',
      email: 'cook@example.com',
      ...active,
    }),
    fakeUser({ id: '0190a000-0000-7000-8000-000000000003', role: 'WAITER', email: 'waiter@example.com', ...active }),
  ]);
  const staffTransaction = staff.$transaction.bind(staff);
  return Object.assign(staff, {
    ingredient: inventory.ingredient,
    inventoryMovement: inventory.inventoryMovement,
    $executeRaw: inventory.$executeRaw,
    $queryRaw: inventory.$queryRaw,
    $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      inventory.$transaction(() => staffTransaction(() => fn({ ...staff, ...inventory.txClient }))),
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

describe('F08 inventory (e2e)', () => {
  let app: INestApplication<App>;
  let db: FakeInventoryDb;
  const http = () => request(app.getHttpServer());
  const body = (over: Record<string, unknown> = {}) => ({
    ingredientId: FLOUR,
    type: 'STOCK_IN',
    quantity: '250',
    expectedStock: '500',
    expectedStockVersion: '0',
    ...over,
  });

  beforeEach(async () => {
    logged.length = 0;
    db = createFakeInventoryDb([stockIngredient({ id: FLOUR })], [{ id: OWNER_ID, fullName: 'Owner One' }]);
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
  const post = (cookie: string, payload: object, key: string | null = KEY, origin: string | null = ORIGIN) => {
    let r = http().post('/api/v1/inventory/adjustments').set('Cookie', cookie);
    if (origin !== null) r = r.set('Origin', origin);
    if (key !== null) r = r.set('Idempotency-Key', key);
    return r.send(payload);
  };

  it('allows the Idempotency-Key header in the CORS preflight for the web origin only', async () => {
    const ok = await http()
      .options('/api/v1/inventory/adjustments')
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,idempotency-key');
    expect(String(ok.headers['access-control-allow-headers'])).toMatch(/Idempotency-Key/i);
    expect(ok.headers['access-control-allow-origin']).toBe(ORIGIN);
    const evil = await http()
      .options('/api/v1/inventory/adjustments')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('401 without a session; 403 for kitchen and waiter on both routes (incl. replays); nothing changes', async () => {
    expect((await http().get('/api/v1/inventory/movements')).status).toBe(401);
    expect((await post('', body())).status).toBe(401);
    for (const email of ['cook@example.com', 'waiter@example.com']) {
      const cookie = await login(email);
      expect((await http().get('/api/v1/inventory/movements').set('Cookie', cookie)).status).toBe(403);
      expect((await post(cookie, body())).status).toBe(403);
    }
    expect(db.movements).toHaveLength(0);
    expect(db.ingredients[0]).toMatchObject({ stockQuantity: '500.000', stockVersion: 0n });
  });

  it('rejects the Owner without or with a foreign Origin (CSRF)', async () => {
    const owner = await login('owner@example.com');
    expect((await post(owner, body(), KEY, null)).status).toBe(403);
    expect((await post(owner, body(), KEY, 'https://evil.example')).status).toBe(403);
    expect(db.movements).toHaveLength(0);
  });

  it('creates (201), replays the same key (200, replayed, no new movement), rejects a reused key (409)', async () => {
    const owner = await login('owner@example.com');
    const first = await post(owner, body()).expect(201);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body).toMatchObject({
      replayed: false,
      movement: { type: 'STOCK_IN', quantityDelta: '250.000', balanceAfter: '750.000' },
      ingredient: { stockQuantity: '750.000', stockVersion: '1', stockStatus: 'HEALTHY' },
    });
    const replay = await post(owner, body()).expect(200);
    expect(replay.body).toMatchObject({ replayed: true, movement: { id: first.body.movement.id } });
    const reused = await post(owner, body({ quantity: '251' })).expect(409);
    expect(reused.body.message).toBe('This Idempotency-Key was already used for a different request.');
    expect(JSON.stringify(reused.body)).not.toMatch(/movement|balance|Owner One/);
    expect(db.movements).toHaveLength(1);
    expect(logged.join('\n')).not.toMatch(/250|11111111/);
  });

  it.each([
    ['missing key', body(), null],
    ['malformed key', body(), 'abc'],
    ['STOCK_OUT type', body({ type: 'STOCK_OUT' }), KEY],
    ['cost field', body({ unitCost: '1.20' }), KEY],
    ['balance field', body({ balanceAfter: '9' }), KEY],
    ['number quantity', body({ quantity: 250 }), KEY],
    ['countedStock on STOCK_IN', body({ countedStock: '5' }), KEY],
    ['waste without reason', body({ type: 'WASTE' }), KEY],
    ['non-UUID ingredient', body({ ingredientId: 'x' }), KEY],
    ['bad version', body({ expectedStockVersion: '1.5' }), KEY],
  ])('POST rejects %s with 400', async (_label, payload, key) => {
    const owner = await login('owner@example.com');
    await post(owner, payload, key).expect(400);
    expect(db.movements).toHaveLength(0);
  });

  it('stale stock/version -> 409; archived -> 409; insufficient waste -> 409', async () => {
    const owner = await login('owner@example.com');
    expect((await post(owner, body({ expectedStockVersion: '3' }))).status).toBe(409);
    expect(
      (
        await post(
          owner,
          body({ type: 'WASTE', quantity: '501', reason: 'spilled' }),
          '22222222-2222-4222-8222-222222222222',
        )
      ).status,
    ).toBe(409);
    const row = db.ingredients[0];
    if (row) row.isArchived = true;
    expect((await post(owner, body(), '33333333-3333-4333-8333-333333333333')).status).toBe(409);
    expect(db.movements).toHaveLength(0);
  });

  it('history: no-store, strict query validation, filters and the stock summary', async () => {
    const owner = await login('owner@example.com');
    await post(owner, body()).expect(201);
    const res = await http().get(`/api/v1/inventory/movements?ingredientId=${FLOUR}`).set('Cookie', owner).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ nextCursor: null, ingredient: { id: FLOUR, stockVersion: '1' } });
    expect(res.body.movements[0]).toMatchObject({ ingredientName: 'Flour', actor: { fullName: 'Owner One' } });
  });

  // The e2e global throttle allows 5 requests per route per test, so query cases are split.
  it.each(['limit=0', 'limit=abc', 'type=SOMETHING', 'cursor=@@', 'ingredientId=x', 'extra=1'])(
    'history rejects ?%s with 400',
    async (q) => {
      const owner = await login('owner@example.com');
      expect((await http().get(`/api/v1/inventory/movements?${q}`).set('Cookie', owner)).status).toBe(400);
    },
  );

  it('has no update or delete routes for movements', async () => {
    const owner = await login('owner@example.com');
    expect((await http().delete('/api/v1/inventory/movements').set('Origin', ORIGIN).set('Cookie', owner)).status).toBe(
      404,
    );
    expect(
      (await http().patch('/api/v1/inventory/adjustments').set('Origin', ORIGIN).set('Cookie', owner).send({})).status,
    ).toBe(404);
  });
});
