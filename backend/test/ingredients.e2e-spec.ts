/**
 * F07 ingredients e2e: the real AppModule (global throttling, Origin/CSRF, session auth, RBAC, ValidationPipe,
 * exception filter) with in-memory database fakes. No database or credentials are needed.
 * Real PostgreSQL behaviour is covered by test/db-isolated/f07-ingredients.db-spec.ts (needs separate approval).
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
import { createFakeIngredientsDb, type FakeIngredientsDb, fakeIngredient } from './support/fake-ingredients-db.js';
import { createFakeStaffDb, fakeUser } from './support/fake-staff-db.js';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct horse battery staple';
const OWNER_ID = '0190a000-0000-7000-8000-000000000001';
const FLOUR_ID = '0190a000-0000-7000-8000-0000000000b1';
const UNKNOWN_ID = '0190a000-0000-7000-8000-0000000000ff';

let passwordHash: string;
/** JSON snapshot that also serialises the F08 bigint stockVersion. */
const snapshot = (rows: unknown): string =>
  JSON.stringify(rows, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value));
const logged: string[] = [];

function combinedDb(ingredients: FakeIngredientsDb) {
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
    ingredient: ingredients.ingredient,
    inventoryMovement: ingredients.inventoryMovement,
    recipeIngredient: ingredients.recipeIngredient,
    orderIngredientRequirement: ingredients.orderIngredientRequirement,
    $executeRaw: ingredients.$executeRaw,
    $queryRaw: ingredients.$queryRaw,
    $transaction: (fn: (tx: unknown) => Promise<unknown>, options?: unknown) =>
      ingredients.$transaction(() => staffTransaction(() => fn({ ...staff, ...ingredients.txClient })), options),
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

describe('F07 ingredients (e2e)', () => {
  let app: INestApplication<App>;
  let db: FakeIngredientsDb;
  const http = () => request(app.getHttpServer());

  beforeEach(async () => {
    logged.length = 0;
    db = createFakeIngredientsDb([
      fakeIngredient({
        id: FLOUR_ID,
        name: 'Flour',
        nameKey: 'flour',
        stockQuantity: '500.000',
        minimumStock: '1000.000',
      }),
    ]);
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

  const mutations: [string, string, Record<string, unknown>][] = [
    ['post', '/api/v1/ingredients', { name: 'Salt', unit: 'G', minimumStock: '0' }],
    ['patch', `/api/v1/ingredients/${FLOUR_ID}`, { minimumStock: '1' }],
  ];
  const send = (method: string, path: string) => (method === 'post' ? http().post(path) : http().patch(path));

  describe('authorization (OWNER only)', () => {
    it('returns 401 without a session', async () => {
      expect((await http().get('/api/v1/ingredients')).status).toBe(401);
      for (const [method, path, body] of mutations) {
        expect((await send(method, path).set('Origin', ORIGIN).send(body)).status).toBe(401);
      }
    });

    it.each(['cook@example.com', 'waiter@example.com'])(
      'returns 403 for %s on every route and changes nothing',
      async (email) => {
        const cookie = await login(email);
        expect((await http().get('/api/v1/ingredients').set('Cookie', cookie)).status).toBe(403);
        const before = snapshot(db.ingredients);
        for (const [method, path, body] of mutations) {
          expect((await send(method, path).set('Origin', ORIGIN).set('Cookie', cookie).send(body)).status).toBe(403);
        }
        expect(snapshot(db.ingredients)).toBe(before);
      },
    );

    it('rejects Owner mutations without or with a foreign Origin (CSRF)', async () => {
      const owner = await login('owner@example.com');
      for (const [method, path, body] of mutations) {
        expect((await send(method, path).set('Cookie', owner).send(body)).status).toBe(403);
        expect(
          (await send(method, path).set('Origin', 'https://evil.example').set('Cookie', owner).send(body)).status,
        ).toBe(403);
      }
      expect(db.ingredients).toHaveLength(1);
    });

    it('has no DELETE endpoint', async () => {
      const owner = await login('owner@example.com');
      expect(
        (await http().delete(`/api/v1/ingredients/${FLOUR_ID}`).set('Origin', ORIGIN).set('Cookie', owner)).status,
      ).toBe(404);
      expect(db.ingredients).toHaveLength(1);
    });
  });

  describe('Owner workflow', () => {
    it('lists with no-store, canonical decimals and derived status; rejects query parameters', async () => {
      const owner = await login('owner@example.com');
      const res = await http().get('/api/v1/ingredients').set('Cookie', owner).expect(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.ingredients).toEqual([
        expect.objectContaining({
          id: FLOUR_ID,
          name: 'Flour',
          stockQuantity: '500.000',
          minimumStock: '1000.000',
          stockStatus: 'LOW_STOCK',
        }),
      ]);
      expect(JSON.stringify(res.body)).not.toMatch(/nameKey|_count/);
      await http().get('/api/v1/ingredients?status=archived').set('Cookie', owner).expect(400);
    });

    it('creates an ingredient with its INITIAL_STOCK movement; logs contain no name or quantity', async () => {
      const owner = await login('owner@example.com');
      const res = await http()
        .post('/api/v1/ingredients')
        .set('Origin', ORIGIN)
        .set('Cookie', owner)
        .send({ name: '  Mozzarella  ', unit: 'G', initialStock: '2500.5', minimumStock: '1000' })
        .expect(201);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.ingredient).toMatchObject({
        name: 'Mozzarella',
        stockQuantity: '2500.500',
        stockStatus: 'HEALTHY',
        unitLocked: true,
      });
      expect(db.movements).toEqual([
        expect.objectContaining({ type: 'INITIAL_STOCK', quantityDelta: '2500.500', actorId: OWNER_ID }),
      ]);
      expect(logged.join('\n')).not.toMatch(/Mozzarella|2500/);
    });

    it.each([
      ['number quantity', { name: 'A', unit: 'G', minimumStock: 5 }],
      ['negative', { name: 'A', unit: 'G', minimumStock: '-1' }],
      ['4 decimals', { name: 'A', unit: 'G', minimumStock: '0.0001' }],
      ['PCS fraction', { name: 'A', unit: 'PCS', initialStock: '2.5', minimumStock: '1' }],
      ['over limit', { name: 'A', unit: 'G', initialStock: '10000001', minimumStock: '0' }],
      ['bad unit', { name: 'A', unit: 'KG', minimumStock: '0' }],
      ['blank name', { name: '   ', unit: 'G', minimumStock: '0' }],
      ['control character', { name: 'a\nb', unit: 'G', minimumStock: '0' }],
      ['missing minimum', { name: 'A', unit: 'G' }],
      ['mass assignment stock', { name: 'A', unit: 'G', minimumStock: '0', stockQuantity: '9' }],
      ['mass assignment archived', { name: 'A', unit: 'G', minimumStock: '0', isArchived: true }],
      ['mass assignment cost', { name: 'A', unit: 'G', minimumStock: '0', unitCost: '1' }],
      ['mass assignment nameKey', { name: 'A', unit: 'G', minimumStock: '0', nameKey: 'x' }],
    ])('POST rejects %s with 400', async (_label, body) => {
      const owner = await login('owner@example.com');
      await http().post('/api/v1/ingredients').set('Origin', ORIGIN).set('Cookie', owner).send(body).expect(400);
      expect(db.ingredients).toHaveLength(1);
      expect(db.movements).toHaveLength(0);
    });

    it('rejects duplicate names (case/spacing) with 409 and a safe body', async () => {
      const owner = await login('owner@example.com');
      const res = await http()
        .post('/api/v1/ingredients')
        .set('Origin', ORIGIN)
        .set('Cookie', owner)
        .send({ name: '  FLOUR ', unit: 'G', minimumStock: '0' })
        .expect(409);
      expect(res.body).toMatchObject({ statusCode: 409, message: 'An ingredient with this name already exists.' });
      expect(JSON.stringify(res.body)).not.toMatch(/name_key|constraint|ingredients_/);
    });

    it.each([
      ['an invalid UUID', '/api/v1/ingredients/not-a-uuid', { minimumStock: '1' }, 400],
      ['an empty body', `/api/v1/ingredients/${FLOUR_ID}`, {}, 400],
      ['stock change attempt', `/api/v1/ingredients/${FLOUR_ID}`, { stockQuantity: '9' }, 400],
      ['isArchived null', `/api/v1/ingredients/${FLOUR_ID}`, { isArchived: null }, 400],
      ['unknown id', `/api/v1/ingredients/${UNKNOWN_ID}`, { minimumStock: '1' }, 404],
    ])('PATCH rejects %s', async (_label, path, body, status) => {
      const owner = await login('owner@example.com');
      await http().patch(path).set('Origin', ORIGIN).set('Cookie', owner).send(body).expect(status);
      expect(db.ingredients[0]?.stockQuantity).toBe('500.000');
    });

    it('PATCH: locked unit -> 409; minimum change recomputes status; archive and unarchive', async () => {
      const owner = await login('owner@example.com');
      const patch = (body: object) =>
        http().patch(`/api/v1/ingredients/${FLOUR_ID}`).set('Origin', ORIGIN).set('Cookie', owner).send(body);
      const locked = await patch({ unit: 'ML' }).expect(409);
      expect(locked.body.message).toMatch(/unit can only be changed/);
      expect((await patch({ minimumStock: '500' }).expect(200)).body.ingredient.stockStatus).toBe('HEALTHY');
      expect((await patch({ isArchived: true }).expect(200)).body.ingredient.isArchived).toBe(true);
      expect((await patch({ isArchived: false }).expect(200)).body.ingredient.isArchived).toBe(false);
    });
  });
});
