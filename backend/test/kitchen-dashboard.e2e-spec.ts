/**
 * F19 Kitchen dashboard e2e: the real AppModule (throttling, session auth, RBAC, exception filter) with the F18 in-memory
 * harness. The snapshot transaction answers canned rows and records every statement, so the tests prove that nothing is
 * written and that refused requests never reach the database. PostgreSQL behaviour is verified in Gate 3.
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
const BASE = '/api/v1/dashboard/kitchen';
let passwordHash: string;

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});

const SINCE = new Date('2026-12-25T09:00:00.000Z');
const ROWS: Record<string, Record<string, unknown>[]> = {
  settings: [{ isolation: 'repeatable read', read_only: 'on' }],
  counts: [{ pending: '2', preparing: '1', ready: '3', ready_today: '7' }],
  recent: [
    { id: '0190a000-0000-7000-8000-000000000101', order_number: 41, status: 'PENDING', table_number: 4,
      table_label: 'Window', since: SINCE, item_count: '3' },
  ],
};

function kindOf(sql: string): string {
  if (sql.includes('transaction_isolation')) return 'settings';
  if (sql.includes('ready_today')) return 'counts';
  if (sql.includes('WITH recent')) return 'recent';
  throw new Error('unexpected SQL');
}

describe('F19 Kitchen dashboard (e2e)', () => {
  let app: INestApplication<App>;
  let statements: string[];
  let snapshots: number;
  const http = () => request(app.getHttpServer());

  beforeEach(async () => {
    statements = [];
    snapshots = 0;
    const active = { isActive: true, passwordHash, activatedAt: new Date('2026-11-02T09:00:00Z') };
    const staff = createFakeStaffDb([
      fakeUser({ id: '0190a000-0000-7000-8000-000000000001', role: 'OWNER', email: 'owner@example.com', ...active }),
      fakeUser({ id: '0190a000-0000-7000-8000-000000000002', role: 'KITCHEN_STAFF', email: 'cook@example.com', ...active }),
      fakeUser({ id: '0190a000-0000-7000-8000-000000000003', role: 'WAITER', email: 'waiter@example.com', ...active }),
    ]);
    const record = (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      statements.push(sql);
      return sql;
    };
    const dashboardTx = {
      $executeRaw: (strings: TemplateStringsArray) => {
        record(strings);
        return Promise.resolve(0);
      },
      $queryRaw: (strings: TemplateStringsArray) => Promise.resolve(ROWS[kindOf(record(strings))]),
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

  async function login(email = 'cook@example.com'): Promise<string> {
    const res = await http()
      .post('/api/v1/auth/login')
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD })
      .expect(200);
    const cookies = res.headers['set-cookie'] as unknown as string[];
    return cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.split(';')[0] ?? '';
  }
  const get = (cookie: string, query = '') => http().get(`${BASE}${query}`).set('Cookie', cookie);

  it('401 without a session, and nothing is read', async () => {
    const res = await get('');
    expect(res.status).toBe(401);
    expect(snapshots).toBe(0);
  });

  it.each(['owner@example.com', 'waiter@example.com'])('403 for %s, and nothing is read', async (email) => {
    const res = await get(await login(email));
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toMatch(/pending|readyToday|Window/);
    expect(snapshots).toBe(0);
  });

  it('kitchen staff get the allowlisted dashboard with no-store from one read-only snapshot', async () => {
    const res = await get(await login()).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      generatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/) as unknown,
      businessDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) as unknown,
      timeZone: 'Asia/Karachi',
      counts: { pending: 2, preparing: 1, ready: 3, readyToday: 7 },
      recent: [
        {
          id: '0190a000-0000-7000-8000-000000000101',
          orderNumber: 41,
          status: 'PENDING',
          table: { number: 4, label: 'Window' },
          since: SINCE.toISOString(),
          itemCount: 3,
        },
      ],
    });
    expect(snapshots).toBe(1);
    expect(statements[0]).toBe('SET TRANSACTION READ ONLY');
    for (const sql of statements) expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
    expect(JSON.stringify(res.body)).not.toMatch(/subtotal|total|payment|token|price/i);
  });

  it.each([
    ['a parameter', '?status=PENDING'],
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
