/**
 * F18 Owner dashboard e2e: the real AppModule (throttling, Origin/CSRF, session auth, RBAC, ValidationPipe, exception
 * filter) with in-memory fakes. No database is needed: the snapshot transaction answers canned aggregate rows and records
 * every statement, so the tests can prove that nothing is written. Aggregation correctness against PostgreSQL is Gate 2.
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
const BASE = '/api/v1/dashboard/owner';
let passwordHash: string;

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});

const ROWS: Record<string, Record<string, unknown>[]> = {
  settings: [{ isolation: 'repeatable read', read_only: 'on' }],
  operational: [{ pending: '1', preparing: '2', ready: '0', served_unpaid: '1' }],
  stock: [{ low_stock: '1', out_of_stock: '1', unread: '1' }],
  financial: [
    { cur_sales: '950.00', cur_discounts: '50.00', cur_paid: '1', prev_sales: '0', prev_discounts: '0', prev_paid: '0' },
  ],
  orders: [{ cur_orders: '3', cur_cancelled: '0', prev_orders: '2', prev_cancelled: '0' }],
  chart: [],
  dishes: [{ name: 'Chicken Karahi', quantity: '2', gross: '1000.00' }],
};

function kindOf(sql: string): string {
  if (sql.includes('transaction_isolation')) return 'settings';
  if (sql.includes('served_unpaid')) return 'operational';
  if (sql.includes('FROM ingredients')) return 'stock';
  if (sql.includes('cur_sales')) return 'financial';
  if (sql.includes('cur_orders')) return 'orders';
  if (sql.includes('AS hour')) return 'chart';
  return 'dishes';
}

describe('F18 Owner dashboard (e2e)', () => {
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
      order: { findMany: () => Promise.resolve([]) },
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

  async function login(email = 'owner@example.com'): Promise<string> {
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
    expect(JSON.stringify(res.body)).not.toContain('950');
    expect(snapshots).toBe(0);
  });

  it.each(['cook@example.com', 'waiter@example.com'])('403 for %s, and nothing is read', async (email) => {
    const res = await get(await login(email));
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toMatch(/950|Karahi|paidSales/);
    expect(snapshots).toBe(0);
  });

  it('the owner gets the dashboard with no-store from one read-only snapshot', async () => {
    const res = await get(await login(), '?period=last7').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({
      timezone: 'Asia/Karachi',
      operational: { pendingOrders: 1, preparingOrders: 2, servedUnpaidOrders: 1, unreadStockAlerts: 1 },
      period: { key: 'last7', complete: false, comparison: { basis: 'SAME_ELAPSED_TIME' } },
      financial: {
        paidSales: { current: '950.00', previous: '0.00', changePercent: null },
        averagePaidOrderValue: { current: '950.00', previous: null, changePercent: null },
        totalOrders: { current: 3, previous: 2, changePercent: '50.0' },
      },
      salesChart: { kind: 'SELECTED_PERIOD' },
      topDishes: [{ rank: 1, name: 'Chicken Karahi', quantity: 2, grossSales: '1000.00' }],
      recentOrders: [],
    });
    expect((res.body as { salesChart: { days: unknown[] } }).salesChart.days).toHaveLength(7);
    expect(snapshots).toBe(1);
    expect(statements[0]).toBe('SET TRANSACTION READ ONLY');
    expect(statements.slice(1).every((sql) => sql.trim().startsWith('SELECT '))).toBe(true);
  });

  it('a custom range in the past is accepted', async () => {
    const res = await get(await login(), '?period=custom&from=2026-11-01&to=2026-11-30').expect(200);
    expect(res.body).toMatchObject({ period: { key: 'custom', from: '2026-11-01', to: '2026-11-30', complete: true } });
  });

  it.each([
    ['an unknown period', '?period=week'],
    ['a repeated period', '?period=today&period=last7'],
    ['an injection attempt', `?period=${encodeURIComponent("today' OR 1=1 --")}`],
    ['custom without dates', '?period=custom'],
    ['custom without to', '?period=custom&from=2026-11-01'],
    ['dates with a fixed period', '?period=today&from=2026-11-01&to=2026-11-02'],
    ['a malformed date', '?period=custom&from=01-11-2026&to=2026-11-02'],
    ['an impossible date', '?period=custom&from=2025-02-29&to=2025-03-01'],
    ['a reversed range', '?period=custom&from=2026-11-10&to=2026-11-01'],
    ['a future end', '?period=custom&from=2026-11-01&to=2999-01-01'],
    ['more than 92 days', '?period=custom&from=2026-01-01&to=2026-06-30'],
    ['an unknown parameter', '?period=today&tz=UTC'],
  ])('400 for %s, before any database read', async (_name, query) => {
    const res = await get(await login(), query);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toMatch(/stack|prisma|select|SQL/i);
    expect(snapshots).toBe(0);
  });
});
