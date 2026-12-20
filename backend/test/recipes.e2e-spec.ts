/**
 * F10 recipe e2e: the real AppModule (global throttling, Origin/CSRF, session auth, RBAC, ValidationPipe incl. nested
 * whitelisting, exception filter) with in-memory database fakes. No database or credentials are needed. Real
 * PostgreSQL behaviour is covered by test/db-isolated/f10-recipes.db-spec.ts (separate approval).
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
import { fakeCategory, fakeMenuItem } from './support/fake-menu-db.js';
import { createFakeRecipeDb, fakeIngredient, type FakeRecipeDb } from './support/fake-recipe-db.js';
import { createFakeStaffDb, fakeUser } from './support/fake-staff-db.js';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct horse battery staple';
const OWNER_ID = '0190a000-0000-7000-8000-000000000001';
const PIZZA_ID = '0190a000-0000-7000-8000-0000000000d1';
const LIVE_ID = '0190a000-0000-7000-8000-0000000000e1';
const DRAFT_ID = '0190a000-0000-7000-8000-0000000000e2';
const CHEESE_ID = '0190a000-0000-7000-8000-0000000000a1';
const FLOUR_ID = '0190a000-0000-7000-8000-0000000000a2';
const EGGS_ID = '0190a000-0000-7000-8000-0000000000a3';
const ARCHIVED_ID = '0190a000-0000-7000-8000-0000000000a4';
const UNKNOWN_ID = '0190a000-0000-7000-8000-0000000000ff';

let passwordHash: string;
const logged: string[] = [];

function combinedDb(recipes: FakeRecipeDb) {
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
    menuCategory: recipes.menuCategory,
    menuItem: recipes.menuItem,
    recipeIngredient: recipes.recipeIngredient,
    $executeRaw: recipes.$executeRaw,
    $queryRaw: recipes.$queryRaw,
    $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      recipes.$transaction((tx) => staffTransaction(() => fn({ ...staff, ...tx }))),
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

interface RecipeBody {
  recipe: {
    menuItemId: string;
    lines: { ingredientId: string; name: string; unit: string; quantityPerDish: string }[];
  };
  item: { id: string; hasRecipe: boolean; isAvailable: boolean; status: string };
  takenOffMenu: boolean;
}

describe('F10 recipes (e2e)', () => {
  let app: INestApplication<App>;
  let db: FakeRecipeDb;
  const http = () => request(app.getHttpServer());

  beforeEach(async () => {
    logged.length = 0;
    const pizza = fakeCategory({ id: PIZZA_ID });
    db = createFakeRecipeDb({
      categories: [pizza],
      items: [
        fakeMenuItem({ id: LIVE_ID, categoryId: PIZZA_ID, isAvailable: true }),
        fakeMenuItem({ id: DRAFT_ID, categoryId: PIZZA_ID, name: 'Veg Pizza', nameKey: 'veg pizza' }),
      ],
      ingredients: [
        fakeIngredient({ id: CHEESE_ID, name: 'Secret Cheese', nameKey: 'secret cheese' }),
        fakeIngredient({ id: FLOUR_ID, name: 'Flour', nameKey: 'flour' }),
        fakeIngredient({ id: EGGS_ID, name: 'Eggs', nameKey: 'eggs', unit: 'PCS' }),
        fakeIngredient({ id: ARCHIVED_ID, name: 'Old', nameKey: 'old', isArchived: true }),
      ],
      recipes: [{ menuItemId: LIVE_ID, ingredientId: CHEESE_ID, quantityPerDish: '150.000' }],
    });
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
  const put = (cookie: string, id: string, body: unknown) =>
    http()
      .put(`/api/v1/menu-items/${id}/recipe`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookie)
      .send(body as object);

  describe('authorization (OWNER only)', () => {
    it('returns 401 without a session', async () => {
      expect((await http().get(`/api/v1/menu-items/${LIVE_ID}/recipe`)).status).toBe(401);
      const res = await http().put(`/api/v1/menu-items/${LIVE_ID}/recipe`).set('Origin', ORIGIN).send({ lines: [] });
      expect(res.status).toBe(401);
    });

    it.each(['cook@example.com', 'waiter@example.com'])('returns 403 for %s and changes nothing', async (email) => {
      const cookie = await login(email);
      const before = JSON.stringify(db.state);
      const get = await http().get(`/api/v1/menu-items/${LIVE_ID}/recipe`).set('Cookie', cookie);
      expect(get.status).toBe(403);
      expect(JSON.stringify(get.body)).not.toContain('Secret Cheese');
      expect((await put(cookie, LIVE_ID, { lines: [] })).status).toBe(403);
      expect(JSON.stringify(db.state)).toBe(before);
    });

    it('rejects a save without an allowed Origin (CSRF) and exposes no DELETE route', async () => {
      const cookie = await login('owner@example.com');
      const noOrigin = await http()
        .put(`/api/v1/menu-items/${LIVE_ID}/recipe`)
        .set('Cookie', cookie)
        .send({ lines: [] });
      expect(noOrigin.status).toBe(403);
      const evil = await http()
        .put(`/api/v1/menu-items/${LIVE_ID}/recipe`)
        .set('Origin', 'https://evil.example')
        .set('Cookie', cookie)
        .send({ lines: [] });
      expect(evil.status).toBe(403);
      const del = await http()
        .delete(`/api/v1/menu-items/${LIVE_ID}/recipe`)
        .set('Origin', ORIGIN)
        .set('Cookie', cookie);
      expect(del.status).toBe(404);
      expect(db.lines()).toHaveLength(1);
    });
  });

  describe('owner workflow', () => {
    it('saves a recipe, publishes the dish, keeps the recipe out of the public menu, and audits ids only', async () => {
      const cookie = await login('owner@example.com');
      const empty = await http().get(`/api/v1/menu-items/${DRAFT_ID}/recipe`).set('Cookie', cookie).expect(200);
      expect(empty.headers['cache-control']).toBe('no-store');
      expect(empty.body).toEqual({ recipe: { menuItemId: DRAFT_ID, lines: [] } });

      const saved = await put(cookie, DRAFT_ID, {
        lines: [
          { ingredientId: FLOUR_ID, quantityPerDish: '250' },
          { ingredientId: EGGS_ID, quantityPerDish: '2' },
        ],
      }).expect(200);
      const body = saved.body as RecipeBody;
      expect(saved.headers['cache-control']).toBe('no-store');
      expect(body.recipe.lines).toEqual([
        { ingredientId: EGGS_ID, name: 'Eggs', unit: 'PCS', quantityPerDish: '2.000' },
        { ingredientId: FLOUR_ID, name: 'Flour', unit: 'G', quantityPerDish: '250.000' },
      ]);
      expect(body.item).toMatchObject({ id: DRAFT_ID, hasRecipe: true, status: 'draft' });
      expect(body.takenOffMenu).toBe(false);
      expect(Object.keys(body.recipe.lines[0] ?? {}).sort()).toEqual([
        'ingredientId',
        'name',
        'quantityPerDish',
        'unit',
      ]);

      await http()
        .patch(`/api/v1/menu-items/${DRAFT_ID}`)
        .set('Origin', ORIGIN)
        .set('Cookie', cookie)
        .send({ isAvailable: true })
        .expect(200);

      const menu = await http().get('/api/v1/menu').expect(200);
      const text = JSON.stringify(menu.body);
      expect(text).toContain('Veg Pizza');
      expect(text).not.toMatch(/Flour|Eggs|Secret Cheese|quantity|recipe|ingredient/i);
      expect(logged.filter((l) => l.startsWith('recipe_replaced'))).toEqual([
        expect.stringMatching(new RegExp(`^recipe_replaced actor=${OWNER_ID} target=${DRAFT_ID} lines=2 \\[`)),
      ]);
      expect(logged.join('\n')).not.toMatch(/Flour|250/);
    });

    it('D3: saving an empty recipe takes an available dish off the public menu', async () => {
      const cookie = await login('owner@example.com');
      expect(JSON.stringify((await http().get('/api/v1/menu').expect(200)).body)).toContain('Chicken Pizza');
      const res = await put(cookie, LIVE_ID, { lines: [] }).expect(200);
      expect(res.body).toMatchObject({ takenOffMenu: true, item: { isAvailable: false, hasRecipe: false } });
      expect((await http().get('/api/v1/menu').expect(200)).body).toEqual({ categories: [] });
    });

    it('returns 409 for an archived ingredient, 400 for an unknown one and 404 for an unknown dish', async () => {
      const cookie = await login('owner@example.com');
      const archived = await put(cookie, DRAFT_ID, { lines: [{ ingredientId: ARCHIVED_ID, quantityPerDish: '1' }] });
      expect(archived.status).toBe(409);
      expect(archived.body.message).toBe('Archived ingredients cannot be used in a recipe. Unarchive them first.');
      const unknown = await put(cookie, DRAFT_ID, { lines: [{ ingredientId: UNKNOWN_ID, quantityPerDish: '1' }] });
      expect(unknown.status).toBe(400);
      expect((await put(cookie, UNKNOWN_ID, { lines: [] })).status).toBe(404);
      expect((await http().get(`/api/v1/menu-items/${UNKNOWN_ID}/recipe`).set('Cookie', cookie)).status).toBe(404);
      expect(db.lines().filter((l) => l.menuItemId === DRAFT_ID)).toEqual([]);
    });
  });

  describe('validation (400, nothing stored)', () => {
    const line = (overrides: Record<string, unknown> = {}) => ({
      ingredientId: FLOUR_ID,
      quantityPerDish: '1',
      ...overrides,
    });
    const tooMany = Array.from({ length: 31 }, (_, i) =>
      line({ ingredientId: `0190a000-0000-7000-8000-0000000001${String(i).padStart(2, '0')}` }),
    );
    it.each([
      [{}, 'missing lines'],
      [{ lines: null }, 'null lines'],
      [{ lines: 'x' }, 'lines not an array'],
      [{ lines: ['x'] }, 'line not an object'],
      [{ lines: [line()], menuItemId: DRAFT_ID }, 'unknown top-level field'],
      [{ lines: [line({ unit: 'KG' })] }, 'unknown line field (mass assignment)'],
      [{ lines: [line({ quantityPerDish: 250 })] }, 'JSON number quantity'],
      [{ lines: [line({ quantityPerDish: '1.2345' })] }, 'four decimals'],
      [{ lines: [line({ quantityPerDish: '0' })] }, 'zero'],
      [{ lines: [line({ quantityPerDish: '-1' })] }, 'negative'],
      [{ lines: [line({ quantityPerDish: '100000.5' })] }, 'above D2 maximum'],
      [{ lines: [line({ ingredientId: EGGS_ID, quantityPerDish: '1.5' })] }, 'fractional PCS'],
      [{ lines: [line({ ingredientId: 'not-a-uuid' })] }, 'bad ingredient id'],
      [{ lines: [line(), line({ quantityPerDish: '2' })] }, 'duplicate ingredient'],
      [{ lines: tooMany }, 'more than 30 lines (D1)'],
    ] as [Record<string, unknown>, string][])('%j (%s)', async (body) => {
      const cookie = await login('owner@example.com');
      const res = await put(cookie, DRAFT_ID, body);
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toMatch(/stack|prisma|SELECT/i);
      expect(db.lines().filter((l) => l.menuItemId === DRAFT_ID)).toEqual([]);
    });

    it('rejects a malformed dish id and query parameters', async () => {
      const cookie = await login('owner@example.com');
      expect((await http().get('/api/v1/menu-items/not-a-uuid/recipe').set('Cookie', cookie)).status).toBe(400);
      expect((await put(cookie, 'not-a-uuid', { lines: [] })).status).toBe(400);
      expect((await http().get(`/api/v1/menu-items/${DRAFT_ID}/recipe?debug=1`).set('Cookie', cookie)).status).toBe(
        400,
      );
    });
  });
});
