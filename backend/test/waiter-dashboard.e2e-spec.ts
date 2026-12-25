/**
 * F20 Waiter dashboard e2e: the real AppModule (throttling, session auth, RBAC, exception filter) with the F18/F19
 * in-memory harness. The snapshot transaction answers canned rows and records every statement and bound value, so the
 * tests prove that nothing is written, that refused requests never reach the database and that the personal count is
 * bound to the session waiter. PostgreSQL behaviour is verified in Gate 3.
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
import { createFakeStaffDb, fakeUser } from './support/fake-staff-db.js';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct horse battery staple';
const BASE = '/api/v1/dashboard/waiter';
const WAITER_ID = '0190a000-0000-7000-8000-000000000003';
const OTHER_WAITER_ID = '0190a000-0000-7000-8000-000000000004';
let passwordHash: string;

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});

const READY_AT = new Date('2026-12-25T09:00:00.000Z');
const ROWS: Record<string, Record<string, unknown>[]> = {
  settings: [{ isolation: 'repeatable read', read_only: 'on' }],
  counts: [{ active_tables: '2', active_orders: '6', pending: '2', preparing: '1', ready: '3', served_by_you: '4' }],
  ready: [
    { id: '0190a000-0000-7000-8000-000000000101', order_number: 41, table_number: 4, table_label: 'Window',
      ready_at: READY_AT, item_count: '3' },
  ],
};

function kindOf(sql: string): string {
  if (sql.includes('transaction_isolation')) return 'settings';
  if (sql.includes('active_tables')) return 'counts';
  if (sql.includes('WITH ready')) return 'ready';
  throw new Error('unexpected SQL');
}

describe('F20 Waiter dashboard (e2e)', () => {
  let app: INestApplication<App>;
  let statements: { sql: string; values: unknown[] }[];
  let snapshots: number;
  const http = () => request(app.getHttpServer());

  beforeEach(async () => {
    statements = [];
    snapshots = 0;
    const active = { isActive: true, passwordHash, activatedAt: new Date('2026-11-02T09:00:00Z') };
    const staff = createFakeStaffDb([
      fakeUser({ id: '0190a000-0000-7000-8000-000000000001', role: 'OWNER', email: 'owner@example.com', ...active }),
      fakeUser({ id: '0190a000-0000-7000-8000-000000000002', role: 'KITCHEN_STAFF', email: 'cook@example.com', ...active }),
      fakeUser({ id: WAITER_ID, role: 'WAITER', email: 'waiter@example.com', ...active }),
      fakeUser({ id: OTHER_WAITER_ID, role: 'WAITER', email: 'waiter2@example.com', ...active }),
    ]);
    const record = (strings: TemplateStringsArray, values: unknown[]) => {
      const sql = strings.join('?');
      statements.push({ sql, values });
      return sql;
    };
    const dashboardTx = {
      $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
        record(strings, values);
        return Promise.resolve(0);
      },
      $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) =>
        Promise.resolve(ROWS[kindOf(record(strings, values))]),
    };
    const staffTransaction = staff.$transaction.bind(staff) as (...args: unknown[]) => Promise<unknown>;
    const combined = Object.assign(staff, {
      $transaction: (fn: (tx: unknown) => Promise<unknown>, options?: { isolationLevel?: string }) => {
        if (options?.isolationLevel !== 'RepeatableRead') return staffTransaction(fn, options);
        snapshots += 1;
        return fn(dashboardTx);
      },
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(combined)
      .compile();
    app = moduleRef.createNestApplication<INestApplication<App>>({ logger: false });
    configureApp(app);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  async function login(email = 'waiter@example.com'): Promise<string> {
    const res = await http()
      .post('/api/v1/auth/login')
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD })
      .expect(200);
    const cookies = res.headers['set-cookie'] as unknown as string[];
    return cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.split(';')[0] ?? '';
  }
  const get = (cookie: string, query = '') => http().get(`${BASE}${query}`).set('Cookie', cookie);
  const countValues = () => statements.find((s) => s.sql.includes('active_tables'))?.values ?? [];

  it('401 without a session, and nothing is read', async () => {
    const res = await get('');
    expect(res.status).toBe(401);
    expect(snapshots).toBe(0);
  });

  it.each(['owner@example.com', 'cook@example.com'])('403 for %s, before any snapshot', async (email) => {
    const res = await get(await login(email));
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toMatch(/activeTables|servedByYouToday|Window/);
    expect(snapshots).toBe(0);
  });

  it('waiters get the allowlisted dashboard with no-store from one read-only snapshot', async () => {
    const res = await get(await login()).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      generatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/) as unknown,
      businessDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) as unknown,
      timeZone: 'Asia/Karachi',
      counts: { activeTables: 2, activeOrders: 6, pending: 2, preparing: 1, ready: 3, servedByYouToday: 4 },
      ready: [
        {
          id: '0190a000-0000-7000-8000-000000000101',
          orderNumber: 41,
          table: { number: 4, label: 'Window' },
          readyAt: READY_AT.toISOString(),
          itemCount: 3,
        },
      ],
    });
    expect(snapshots).toBe(1);
    expect(statements[0]?.sql).toBe('SET TRANSACTION READ ONLY');
    for (const { sql } of statements) expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
    expect(JSON.stringify(res.body)).not.toMatch(/subtotal|total|payment|token|price|email/i);
  });

  it('binds the personal count to the session waiter (never a request value)', async () => {
    await get(await login()).expect(200);
    expect(countValues()[0]).toBe(WAITER_ID);
    statements = [];
    await get(await login('waiter2@example.com')).expect(200);
    expect(countValues()[0]).toBe(OTHER_WAITER_ID);
  });

  it.each([
    ['a waiter id parameter', `?waiterId=${OTHER_WAITER_ID}`],
    ['a repeated parameter', '?a=1&a=2'],
    ['a bare key', '?refresh'],
    ['an empty key', '?=1'],
    ['an array parameter', '?status[]=READY'],
  ])('400 for %s, before any database read', async (_name, query) => {
    const res = await get(await login(), query);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toMatch(/stack|prisma|select|SQL/i);
    expect(snapshots).toBe(0);
  });

  it('is rate limited (429 after 30 requests per minute)', async () => {
    const cookie = await login();
    for (let i = 0; i < 30; i += 1) await get(cookie).expect(200);
    await get(cookie).expect(429);
    expect(snapshots).toBe(30);
  });
});
