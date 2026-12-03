/**
 * F06 tables e2e: the real AppModule (global throttling, Origin/CSRF, session auth, RBAC, ValidationPipe,
 * exception filter) with in-memory database fakes. No database or credentials are needed.
 * Real PostgreSQL behaviour is covered by test/db/f06-tables.db-spec.ts (rollback-only) and
 * test/db-isolated/f06-tables-concurrency.db-spec.ts (isolated database), which need separate approval to run.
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
import { hashOrderingToken } from '../src/tables/ordering-token.js';
import { createFakeStaffDb, fakeUser } from './support/fake-staff-db.js';
import { createFakeTablesDb, type FakeTablesDb, fakeTable } from './support/fake-tables-db.js';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct horse battery staple';
const UNKNOWN_ID = '0190a000-0000-7000-8000-0000000000ff';

let passwordHash: string;
const logged: string[] = [];

function seedUsers() {
  const active = { isActive: true, passwordHash, activatedAt: new Date('2026-11-02T09:00:00Z') };
  return [
    fakeUser({ id: '0190a000-0000-7000-8000-000000000001', role: 'OWNER', email: 'owner@example.com', ...active }),
    fakeUser({
      id: '0190a000-0000-7000-8000-000000000002',
      role: 'KITCHEN_STAFF',
      email: 'cook@example.com',
      ...active,
    }),
    fakeUser({ id: '0190a000-0000-7000-8000-000000000003', role: 'WAITER', email: 'waiter@example.com', ...active }),
  ];
}

/** Auth fake (users/sessions) + tables fake behind one PrismaService stand-in. */
function combinedDb(tables: FakeTablesDb) {
  const staff = createFakeStaffDb(seedUsers());
  const staffTransaction = staff.$transaction.bind(staff);
  return Object.assign(staff, {
    restaurantTable: tables.restaurantTable,
    order: tables.order,
    $executeRaw: tables.$executeRaw,
    $queryRaw: tables.$queryRaw,
    $transaction: (arg: unknown, options?: unknown) =>
      Array.isArray(arg) || typeof arg !== 'function'
        ? tables.$transaction(arg, options)
        : tables.$transaction(
            () => staffTransaction(() => (arg as (tx: unknown) => Promise<unknown>)({ ...staff, ...tables.txClient })),
            options,
          ),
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
  const capture = (message: unknown) => {
    logged.push(String(message));
  };
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'error').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'debug').mockImplementation(capture);
});

describe('F06 tables (e2e)', () => {
  let app: INestApplication<App>;
  let tables: FakeTablesDb;
  const http = () => request(app.getHttpServer());

  beforeEach(async () => {
    logged.length = 0;
    tables = createFakeTablesDb(
      [fakeTable({ id: '0190a000-0000-7000-8000-0000000000a1', number: 1, orderingTokenHash: 'a'.repeat(64) })],
      [{ id: 'o1', tableId: '0190a000-0000-7000-8000-0000000000a1', status: 'SERVED', paymentStatus: 'UNPAID' }],
    );
    app = await createApp(combinedDb(tables));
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

  const TABLE_ID = '0190a000-0000-7000-8000-0000000000a1';
  const mutations: [string, string, Record<string, unknown>][] = [
    ['post', '/api/v1/tables', { number: 2 }],
    ['patch', `/api/v1/tables/${TABLE_ID}`, { isActive: false }],
    ['post', `/api/v1/tables/${TABLE_ID}/ordering-link`, { expectedIssuedAt: null }],
  ];
  const send = (method: string, path: string) => (method === 'post' ? http().post(path) : http().patch(path));

  describe('authorization', () => {
    it('returns 401 without a session on every route', async () => {
      expect((await http().get('/api/v1/tables')).status).toBe(401);
      for (const [method, path, body] of mutations) {
        expect((await send(method, path).set('Origin', ORIGIN).send(body)).status, `${method} ${path}`).toBe(401);
      }
    });

    it('returns 403 for KITCHEN_STAFF on every route and changes nothing', async () => {
      const cook = await login('cook@example.com');
      expect((await http().get('/api/v1/tables').set('Cookie', cook)).status).toBe(403);
      const before = JSON.stringify(tables.tables);
      for (const [method, path, body] of mutations) {
        const res = await send(method, path).set('Origin', ORIGIN).set('Cookie', cook).send(body);
        expect(res.status, `${method} ${path}`).toBe(403);
      }
      expect(JSON.stringify(tables.tables)).toBe(before);
    });

    it('lets WAITER read a minimal view but not mutate', async () => {
      const waiter = await login('waiter@example.com');
      const res = await http().get('/api/v1/tables').set('Cookie', waiter).expect(200);
      expect(res.body).toEqual({
        tables: [{ id: TABLE_ID, number: 1, label: null, isActive: true, occupancy: 'OCCUPIED', openOrderCount: 1 }],
      });
      for (const [method, path, body] of mutations) {
        const denied = await send(method, path).set('Origin', ORIGIN).set('Cookie', waiter).send(body);
        expect(denied.status, `${method} ${path}`).toBe(403);
      }
    });

    it('rejects mutations without or with a foreign Origin (CSRF), even for the Owner', async () => {
      const owner = await login('owner@example.com');
      for (const [method, path, body] of mutations) {
        expect((await send(method, path).set('Cookie', owner).send(body)).status).toBe(403);
        expect(
          (await send(method, path).set('Origin', 'https://evil.example').set('Cookie', owner).send(body)).status,
        ).toBe(403);
      }
      expect(tables.tables).toHaveLength(1);
    });
  });

  describe('Owner workflow and sensitive data', () => {
    it('lists tables for the Owner with no-store and without token hashes', async () => {
      const owner = await login('owner@example.com');
      const res = await http().get('/api/v1/tables').set('Cookie', owner).expect(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.tables[0]).toMatchObject({ number: 1, occupancy: 'OCCUPIED', openOrderCount: 1 });
      expect(JSON.stringify(res.body)).not.toMatch(/a{64}|orderingTokenHash|ordering_token|#table=/);
    });

    it('rejects query parameters on GET', async () => {
      const owner = await login('owner@example.com');
      await http().get('/api/v1/tables?status=active').set('Cookie', owner).expect(400);
    });

    it('creates a table: 201, one-time link from PUBLIC_WEB_ORIGIN, no-store, hash stored, nothing sensitive logged', async () => {
      const owner = await login('owner@example.com');
      const res = await http()
        .post('/api/v1/tables')
        .set('Origin', ORIGIN)
        .set('Host', 'evil.example')
        .set('X-Forwarded-Host', 'evil.example')
        .set('Cookie', owner)
        .send({ number: 12, label: ' Window ' })
        .expect(201);
      expect(res.headers['cache-control']).toBe('no-store');
      const url = res.body.orderingLink.url as string;
      expect(url).toMatch(/^http:\/\/localhost:5173\/menu#table=[A-Za-z0-9_-]{43}$/);
      const token = url.split('#table=')[1] ?? '';
      const created = tables.tables.find((t) => t.number === 12);
      expect(created?.orderingTokenHash).toBe(hashOrderingToken(token));
      expect(JSON.stringify(res.body)).not.toContain(hashOrderingToken(token));
      expect(res.body.table).toMatchObject({ number: 12, label: 'Window', isActive: true, occupancy: 'AVAILABLE' });

      // The link is never returned again.
      const list = await http().get('/api/v1/tables').set('Cookie', owner).expect(200);
      expect(JSON.stringify(list.body)).not.toContain(token);

      const logs = logged.join('\n');
      expect(logs).toContain('table_created');
      expect(logs).not.toContain(token);
      expect(logs).not.toContain(hashOrderingToken(token));
      expect(logs).not.toContain('#table=');
    });

    it('rejects a duplicate number with 409 and the API error shape', async () => {
      const owner = await login('owner@example.com');
      const res = await http()
        .post('/api/v1/tables')
        .set('Origin', ORIGIN)
        .set('Cookie', owner)
        .send({ number: 1 })
        .expect(409);
      expect(res.body).toMatchObject({ statusCode: 409, message: 'A table with this number already exists.' });
      expect(JSON.stringify(res.body)).not.toMatch(/restaurant_tables|constraint|a{64}/);
    });

    it.each([
      ['number 0', { number: 0 }],
      ['number 10000', { number: 10000 }],
      ['negative', { number: -1 }],
      ['float', { number: 1.5 }],
      ['string number', { number: '3' }],
      ['missing number', { label: 'x' }],
      ['blank label', { number: 3, label: '   ' }],
      ['label too long', { number: 3, label: 'x'.repeat(61) }],
      ['control character', { number: 3, label: 'a\nb' }],
      ['mass assignment isActive', { number: 3, isActive: false }],
      ['mass assignment hash', { number: 3, orderingTokenHash: 'a'.repeat(64) }],
      ['mass assignment id', { number: 3, id: UNKNOWN_ID }],
      ['mass assignment occupancy', { number: 3, occupancy: 'AVAILABLE' }],
    ])('POST rejects %s with 400', async (_label, body) => {
      const owner = await login('owner@example.com');
      await http().post('/api/v1/tables').set('Origin', ORIGIN).set('Cookie', owner).send(body).expect(400);
      expect(tables.tables).toHaveLength(1);
    });

    it('stores SQL/HTML-looking labels as plain text', async () => {
      const owner = await login('owner@example.com');
      const label = "x'); DROP TABLE orders;--<script>";
      const res = await http()
        .post('/api/v1/tables')
        .set('Origin', ORIGIN)
        .set('Cookie', owner)
        .send({ number: 5, label })
        .expect(201);
      expect(res.body.table.label).toBe(label);
    });

    // The e2e global throttle allows 5 requests per route per test, so PATCH cases are split.
    it.each([
      ['an invalid UUID', '/api/v1/tables/not-a-uuid', { isActive: false }],
      ['an empty body', `/api/v1/tables/${TABLE_ID}`, {}],
      ['a non-boolean isActive', `/api/v1/tables/${TABLE_ID}`, { isActive: 'no' }],
      ['isActive null', `/api/v1/tables/${TABLE_ID}`, { isActive: null }],
      ['number null', `/api/v1/tables/${TABLE_ID}`, { number: null }],
      ['mass assignment', `/api/v1/tables/${TABLE_ID}`, { orderingTokenRotatedAt: null }],
    ])('PATCH rejects %s with 400', async (_label, path, body) => {
      const owner = await login('owner@example.com');
      await http().patch(path).set('Origin', ORIGIN).set('Cookie', owner).send(body).expect(400);
      expect(tables.tables[0]?.isActive).toBe(true);
    });

    it('PATCH returns 404 for unknown ids and updates a known table', async () => {
      const owner = await login('owner@example.com');
      const patch = (path: string, body: object) =>
        http().patch(path).set('Origin', ORIGIN).set('Cookie', owner).send(body);
      await patch(`/api/v1/tables/${UNKNOWN_ID}`, { isActive: false }).expect(404);
      const ok = await patch(`/api/v1/tables/${TABLE_ID}`, { isActive: false, label: 'Bar' }).expect(200);
      expect(ok.headers['cache-control']).toBe('no-store');
      expect(ok.body.table).toMatchObject({ isActive: false, label: 'Bar', occupancy: 'OCCUPIED' });
      expect(ok.body).not.toHaveProperty('orderingLink');
      expect(JSON.stringify(ok.body)).not.toContain('#table=');
    });

    it('rotates with compare-and-swap: success returns a new link once, stale/replay -> 409, old token replaced', async () => {
      const owner = await login('owner@example.com');
      const rotate = (expectedIssuedAt: unknown) =>
        http()
          .post(`/api/v1/tables/${TABLE_ID}/ordering-link`)
          .set('Origin', ORIGIN)
          .set('Cookie', owner)
          .send({ expectedIssuedAt });
      await rotate(undefined).expect(400);
      await rotate('yesterday').expect(400);
      const first = await rotate(null).expect(200);
      expect(first.headers['cache-control']).toBe('no-store');
      const token = (first.body.orderingLink.url as string).split('#table=')[1] ?? '';
      expect(tables.tables[0]?.orderingTokenHash).toBe(hashOrderingToken(token));
      expect(tables.tables[0]?.orderingTokenHash).not.toBe('a'.repeat(64));
      // Replay of the same request:
      const replay = await rotate(null).expect(409);
      expect(JSON.stringify(replay.body)).not.toContain('#table=');
      await rotate(first.body.orderingLink.issuedAt).expect(200);
      expect(logged.filter((l) => l.startsWith('table_link_rotated'))).toHaveLength(2);
      expect(logged.join('\n')).not.toContain(token);
    });

    it('throttles rotation more strictly than the global limit (10 per minute)', async () => {
      const owner = await login('owner@example.com');
      const statuses: number[] = [];
      for (let i = 0; i < 11; i += 1) {
        const res = await http()
          .post(`/api/v1/tables/${UNKNOWN_ID}/ordering-link`)
          .set('Origin', ORIGIN)
          .set('Cookie', owner)
          .send({ expectedIssuedAt: null });
        statuses.push(res.status);
      }
      expect(statuses.slice(0, 10).every((s) => s === 404)).toBe(true);
      expect(statuses[10]).toBe(429);
    });

    it('has no DELETE endpoint', async () => {
      const owner = await login('owner@example.com');
      const res = await http().delete(`/api/v1/tables/${TABLE_ID}`).set('Origin', ORIGIN).set('Cookie', owner);
      expect(res.status).toBe(404);
      expect(tables.tables).toHaveLength(1);
    });
  });
});
