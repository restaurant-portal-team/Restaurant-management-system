/**
 * F09 menu e2e: the real AppModule (global throttling, Origin/CSRF, session auth, RBAC, ValidationPipe, exception
 * filter) with in-memory database fakes. No database or credentials are needed. Real PostgreSQL behaviour is covered by
 * test/db-isolated/f09-menu.db-spec.ts (separate approval).
 */
import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { SESSION_COOKIE } from '../src/auth/auth.constants.js';
import { hashPassword } from '../src/auth/password.js';
import { PUBLIC_MENU_THROTTLE } from '../src/menu/menu.controller.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { createFakeMenuDb, fakeCategory, type FakeMenuDb, fakeMenuItem } from './support/fake-menu-db.js';
import { createFakeStaffDb, fakeUser } from './support/fake-staff-db.js';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct horse battery staple';
const OWNER_ID = '0190a000-0000-7000-8000-000000000001';
const PIZZA_ID = '0190a000-0000-7000-8000-0000000000d1';
const SECRET_ID = '0190a000-0000-7000-8000-0000000000d2';
const ITEM_ID = '0190a000-0000-7000-8000-0000000000e1';
const DRAFT_ID = '0190a000-0000-7000-8000-0000000000e2';
const UNKNOWN_ID = '0190a000-0000-7000-8000-0000000000ff';

let passwordHash: string;
const logged: string[] = [];

function combinedDb(menu: FakeMenuDb) {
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
    menuCategory: menu.menuCategory,
    menuItem: menu.menuItem,
    recipeIngredient: menu.recipeIngredient,
    $executeRaw: menu.$executeRaw,
    $queryRaw: menu.$queryRaw,
    $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      menu.$transaction((tx) => staffTransaction(() => fn({ ...staff, ...tx }))),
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

describe('F09 menu (e2e)', () => {
  let app: INestApplication<App>;
  let db: FakeMenuDb;
  const http = () => request(app.getHttpServer());

  beforeEach(async () => {
    logged.length = 0;
    const pizza = fakeCategory({ id: PIZZA_ID, name: 'Pizza', nameKey: 'pizza' });
    const secret = fakeCategory({ id: SECRET_ID, name: 'Secret', nameKey: 'secret', isActive: false, sortOrder: 1 });
    db = createFakeMenuDb({
      categories: [pizza, secret],
      items: [
        fakeMenuItem({
          id: ITEM_ID,
          categoryId: PIZZA_ID,
          name: 'Chicken Pizza',
          nameKey: 'chicken pizza',
          description: 'Cheesy',
          price: '1200.00',
          isAvailable: true,
        }),
        fakeMenuItem({ id: DRAFT_ID, categoryId: PIZZA_ID, name: 'Veg Pizza', nameKey: 'veg pizza' }),
        fakeMenuItem({ categoryId: PIZZA_ID, name: 'Old', nameKey: 'old', isArchived: true }),
        fakeMenuItem({ categoryId: SECRET_ID, name: 'Hidden', nameKey: 'hidden', isAvailable: true }),
      ],
      recipes: [{ menuItemId: ITEM_ID, ingredientId: 'i' }],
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

  const ownerRoutes: [string, string, Record<string, unknown>?][] = [
    ['get', '/api/v1/menu/categories'],
    ['post', '/api/v1/menu/categories', { name: 'Desserts' }],
    ['patch', `/api/v1/menu/categories/${PIZZA_ID}`, { isActive: false }],
    ['get', '/api/v1/menu-items'],
    ['post', '/api/v1/menu-items', { name: 'X', categoryId: PIZZA_ID, price: '1' }],
    ['patch', `/api/v1/menu-items/${DRAFT_ID}`, { price: '2' }],
  ];
  const call = (method: string, path: string) =>
    method === 'get' ? http().get(path) : method === 'post' ? http().post(path) : http().patch(path);

  describe('authorization (OWNER only for management)', () => {
    it('returns 401 without a session', async () => {
      for (const [method, path, body] of ownerRoutes) {
        const res = await call(method, path).set('Origin', ORIGIN).send(body);
        expect(res.status).toBe(401);
      }
    });

    it.each(['cook@example.com', 'waiter@example.com'])('returns 403 for %s and changes nothing', async (email) => {
      const cookie = await login(email);
      const before = JSON.stringify(db.state);
      for (const [method, path, body] of ownerRoutes) {
        const res = await call(method, path).set('Origin', ORIGIN).set('Cookie', cookie).send(body);
        expect(res.status).toBe(403);
      }
      expect(JSON.stringify(db.state)).toBe(before);
    });

    it('rejects mutations without an allowed Origin (CSRF guard)', async () => {
      const cookie = await login('owner@example.com');
      const res = await http().post('/api/v1/menu/categories').set('Cookie', cookie).send({ name: 'Desserts' });
      expect(res.status).toBe(403);
      const evil = await http()
        .patch(`/api/v1/menu-items/${DRAFT_ID}`)
        .set('Origin', 'https://evil.example')
        .set('Cookie', cookie)
        .send({ price: '1' });
      expect(evil.status).toBe(403);
      expect(db.state.categories).toHaveLength(2);
    });

    it('exposes no DELETE routes', async () => {
      const cookie = await login('owner@example.com');
      for (const path of [`/api/v1/menu-items/${DRAFT_ID}`, `/api/v1/menu/categories/${PIZZA_ID}`]) {
        const res = await http().delete(path).set('Origin', ORIGIN).set('Cookie', cookie);
        expect(res.status).toBe(404);
      }
    });
  });

  describe('owner workflow', () => {
    it('creates a category and a draft dish, refuses to publish it without a recipe, and audits ids only', async () => {
      const cookie = await login('owner@example.com');
      const cat = await http()
        .post('/api/v1/menu/categories')
        .set('Origin', ORIGIN)
        .set('Cookie', cookie)
        .send({ name: '  Desserts ' })
        .expect(201);
      expect(cat.headers['cache-control']).toBe('no-store');
      expect(cat.body.category).toMatchObject({ name: 'Desserts', isActive: true, itemCount: 0 });

      const item = await http()
        .post('/api/v1/menu-items')
        .set('Origin', ORIGIN)
        .set('Cookie', cookie)
        .send({ name: 'Kheer', categoryId: cat.body.category.id, price: '350.5', description: 'Rice pudding' })
        .expect(201);
      expect(item.body.item).toMatchObject({ name: 'Kheer', price: '350.50', status: 'draft', hasRecipe: false });

      const publish = await http()
        .patch(`/api/v1/menu-items/${item.body.item.id}`)
        .set('Origin', ORIGIN)
        .set('Cookie', cookie)
        .send({ isAvailable: true })
        .expect(409);
      expect(publish.body.message).toBe('Add a recipe to this dish before putting it on the menu.');

      const list = await http().get('/api/v1/menu-items?status=draft').set('Cookie', cookie).expect(200);
      expect((list.body as { items: { name: string }[] }).items.map((i) => i.name)).toEqual(['Kheer', 'Veg Pizza']);
      const audit = logged.filter((l) => l.startsWith('menu_'));
      expect(audit).toHaveLength(2);
      expect(audit.join(' ')).not.toMatch(/Kheer|Desserts|350|pudding/);
    });

    it('archives a published dish (taking it off the menu) and lists categories with counts', async () => {
      const cookie = await login('owner@example.com');
      const res = await http()
        .patch(`/api/v1/menu-items/${ITEM_ID}`)
        .set('Origin', ORIGIN)
        .set('Cookie', cookie)
        .send({ isArchived: true })
        .expect(200);
      expect(res.body.item).toMatchObject({ isArchived: true, isAvailable: false, status: 'archived' });
      const cats = await http().get('/api/v1/menu/categories').set('Cookie', cookie).expect(200);
      const categories = (cats.body as { categories: { name: string; itemCount: number }[] }).categories;
      expect(categories.map((c) => [c.name, c.itemCount])).toEqual([
        ['Pizza', 1],
        ['Secret', 1],
      ]);
    });

    it('duplicate names -> 409; unknown ids -> 404; unknown category in body -> 400', async () => {
      const cookie = await login('owner@example.com');
      const send = (method: 'post' | 'patch', path: string, body: object) =>
        (method === 'post' ? http().post(path) : http().patch(path))
          .set('Origin', ORIGIN)
          .set('Cookie', cookie)
          .send(body);
      expect((await send('post', '/api/v1/menu/categories', { name: 'PIZZA' })).status).toBe(409);
      expect(
        (await send('post', '/api/v1/menu-items', { name: 'chicken  PIZZA', categoryId: PIZZA_ID, price: '1' })).status,
      ).toBe(409);
      expect((await send('patch', `/api/v1/menu-items/${UNKNOWN_ID}`, { price: '1' })).status).toBe(404);
      expect((await send('patch', `/api/v1/menu/categories/${UNKNOWN_ID}`, { isActive: true })).status).toBe(404);
      expect(
        (await send('post', '/api/v1/menu-items', { name: 'New', categoryId: UNKNOWN_ID, price: '1' })).status,
      ).toBe(400);
    });
  });

  describe('validation and mass assignment', () => {
    it.each([
      [{ name: 'A', categoryId: PIZZA_ID, price: 12 }, 'JSON number price'],
      [{ name: 'A', categoryId: PIZZA_ID, price: '1.234' }, 'three decimals'],
      [{ name: 'A', categoryId: PIZZA_ID, price: '-5' }, 'negative'],
      [{ name: 'A', categoryId: PIZZA_ID, price: '1000000.01' }, 'above maximum'],
      [{ name: 'A', categoryId: PIZZA_ID, price: '1', isAvailable: true }, 'isAvailable on create'],
      [{ name: 'A', categoryId: PIZZA_ID, price: '1', imageUrl: 'https://x.example/a.png' }, 'imageUrl (D2)'],
      [{ name: 'A', categoryId: PIZZA_ID, price: '1', nameKey: 'a' }, 'nameKey'],
      [{ name: 'A', categoryId: 'not-a-uuid', price: '1' }, 'bad categoryId'],
      [{ name: '', categoryId: PIZZA_ID, price: '1' }, 'empty name'],
    ] as [Record<string, unknown>, string][])('POST /menu-items rejects %j (%s) with 400', async (body) => {
      const cookie = await login('owner@example.com');
      const res = await http().post('/api/v1/menu-items').set('Origin', ORIGIN).set('Cookie', cookie).send(body);
      expect(res.status).toBe(400);
      expect(db.state.items).toHaveLength(4);
    });

    it('rejects bad path ids, unknown query parameters and invalid filters', async () => {
      const cookie = await login('owner@example.com');
      expect(
        (await http().patch('/api/v1/menu-items/1').set('Origin', ORIGIN).set('Cookie', cookie).send({ price: '1' }))
          .status,
      ).toBe(400);
      expect((await http().get('/api/v1/menu/categories?x=1').set('Cookie', cookie)).status).toBe(400);
      expect((await http().get('/api/v1/menu-items?status=deleted').set('Cookie', cookie)).status).toBe(400);
      expect((await http().get('/api/v1/menu-items?sort=price').set('Cookie', cookie)).status).toBe(400);
    });

    it('category sortOrder must be an integer 0-999 and isActive a boolean', async () => {
      const cookie = await login('owner@example.com');
      const patch = (body: object) =>
        http().patch(`/api/v1/menu/categories/${PIZZA_ID}`).set('Origin', ORIGIN).set('Cookie', cookie).send(body);
      expect((await patch({ sortOrder: 1000 })).status).toBe(400);
      expect((await patch({ sortOrder: 1.5 })).status).toBe(400);
      expect((await patch({ isActive: 'false' })).status).toBe(400);
      expect((await patch({})).status).toBe(400);
    });

    it('stores script-like text verbatim as data (rendered escaped by React)', async () => {
      const cookie = await login('owner@example.com');
      const res = await http()
        .post('/api/v1/menu-items')
        .set('Origin', ORIGIN)
        .set('Cookie', cookie)
        .send({
          name: '<img src=x onerror=alert(1)>',
          categoryId: PIZZA_ID,
          price: '1',
          description: "'; DROP TABLE x;--",
        })
        .expect(201);
      expect(res.body.item).toMatchObject({ name: '<img src=x onerror=alert(1)>', description: "'; DROP TABLE x;--" });
      expect(res.headers['content-type']).toContain('application/json');
    });
  });

  describe('public menu (D3)', () => {
    it('is readable without a session and returns ONLY allowlisted fields of visible dishes', async () => {
      const res = await http().get('/api/v1/menu').expect(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(res.body).toEqual({
        categories: [
          {
            id: PIZZA_ID,
            name: 'Pizza',
            items: [{ id: ITEM_ID, name: 'Chicken Pizza', description: 'Cheesy', price: '1200.00', imageUrl: null }],
          },
        ],
      });
      const text = JSON.stringify(res.body);
      for (const leak of [
        'isAvailable',
        'isArchived',
        'recipe',
        'stock',
        'nameKey',
        'createdAt',
        'Hidden',
        'Veg',
        'Old',
      ]) {
        expect(text).not.toContain(leak);
      }
    });

    it('rejects query parameters and has no write routes', async () => {
      expect((await http().get('/api/v1/menu?table=abc')).status).toBe(400);
      expect((await http().post('/api/v1/menu').set('Origin', ORIGIN).send({})).status).toBe(404);
    });

    it(`is throttled at ${String(PUBLIC_MENU_THROTTLE.limit)} requests per minute`, async () => {
      for (let i = 0; i < PUBLIC_MENU_THROTTLE.limit; i += 1) {
        expect((await http().get('/api/v1/menu')).status).toBe(200);
      }
      expect((await http().get('/api/v1/menu')).status).toBe(429);
    });
  });
});
