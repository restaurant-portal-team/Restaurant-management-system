/**
 * F17 low-stock alert e2e: the real AppModule (throttling, Origin/CSRF, session auth, RBAC, ValidationPipe, exception
 * filter) with in-memory fakes. No database, AWS account or credentials are needed. The e2e global throttle allows 5
 * requests per route per test, so cases are split.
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
import { StockAlertReconciler } from '../src/stock-alerts/stock-alert-reconciler.js';
import { createFakeStaffDb, fakeUser } from './support/fake-staff-db.js';
import { createFakeStockAlertsDb, type FakeStockAlertsDb } from './support/fake-stock-alerts-db.js';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct horse battery staple';
const OWNER_ID = '0190a000-0000-7000-8000-000000000001';
const UNKNOWN_ID = '0190a000-0000-7000-8000-0000000000ff';
const BASE = '/api/v1/inventory/low-stock';
let passwordHash: string;
const logged: string[] = [];

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

beforeEach(() => {
  logged.length = 0;
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation((m: unknown) => {
      logged.push(String(m));
    });
  }
});

describe('F17 low-stock alerts (e2e)', () => {
  let app: INestApplication<App>;
  let db: FakeStockAlertsDb;
  const http = () => request(app.getHttpServer());

  beforeEach(async () => {
    const base = { unit: 'G', minimumStock: '100.000', isArchived: false };
    db = createFakeStockAlertsDb([
      { ...base, id: '0190a000-0000-7000-8000-00000000000a', name: 'Flour', stockQuantity: '50.000' },
      { ...base, id: '0190a000-0000-7000-8000-00000000000b', name: 'Eggs', stockQuantity: '0.000' },
      { ...base, id: '0190a000-0000-7000-8000-00000000000c', name: 'Salt', stockQuantity: '100.000' },
    ]);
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
    const combined = Object.assign(staff, {
      ingredient: db.ingredient,
      stockAlert: db.stockAlert,
      notificationOutbox: db.notificationOutbox,
      $executeRaw: db.$executeRaw,
      $queryRaw: db.$queryRaw,
      $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
        db.$transaction(() => staffTransaction(() => fn({ ...staff, ...db.client, user: staff.user }))),
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(combined)
      .compile();
    app = moduleRef.createNestApplication<INestApplication<App>>({ logger: false });
    configureApp(app);
    await app.init();
    await app.get(StockAlertReconciler).reconcile();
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
  const get = (cookie: string, path = '') => http().get(`${BASE}${path}`).set('Cookie', cookie);
  const read = (cookie: string, body: unknown, origin: string | null = ORIGIN) => {
    let r = http().post(`${BASE}/read`).set('Cookie', cookie);
    if (origin !== null) r = r.set('Origin', origin);
    return r.send(body as object);
  };
  const first = () => ({ id: db.tables.alerts[0]?.id ?? '', version: 1 });
  const allUnread = () => {
    expect(db.tables.alerts.every((a) => a.readAt === null)).toBe(true);
  };

  it('401 without a session on all three routes', async () => {
    for (const res of [await get(''), await get('', '/count'), await read('', { alerts: [first()] })]) {
      expect(res.status).toBe(401);
    }
    allUnread();
  });

  it.each(['cook@example.com', 'waiter@example.com'])('403 for %s on all three routes', async (email) => {
    const cookie = await login(email);
    for (const res of [await get(cookie), await get(cookie, '/count'), await read(cookie, { alerts: [first()] })]) {
      expect(res.status).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('Flour');
    }
    allUnread();
  });

  it('403 for a missing or foreign Origin on read', async () => {
    const cookie = await login();
    expect((await read(cookie, { alerts: [first()] }, null)).status).toBe(403);
    expect((await read(cookie, { alerts: [first()] }, 'https://evil.example')).status).toBe(403);
    allUnread();
  });

  it('the owner gets OUT before LOW with matching counts and no-store', async () => {
    const cookie = await login();
    const list = await get(cookie).expect(200);
    expect(list.headers['cache-control']).toBe('no-store');
    expect(list.body).toMatchObject({
      activeCount: 2,
      unreadCount: 2,
      alerts: [
        { ingredientName: 'Eggs', stockStatus: 'OUT_OF_STOCK', isRead: false, version: 1 },
        { ingredientName: 'Flour', stockStatus: 'LOW_STOCK', stockQuantity: '50.000', minimumStock: '100.000' },
      ],
    });
    const count = await get(cookie, '/count').expect(200);
    expect(count.headers['cache-control']).toBe('no-store');
    expect(count.body).toEqual({ activeCount: 2, unreadCount: 2 });
  });

  it('marks read once, keeps the alert open, ignores a retry, a stale version and an unknown id', async () => {
    const cookie = await login();
    const res = await read(cookie, { alerts: [first(), { id: UNKNOWN_ID, version: 1 }] }).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ marked: 1, ignored: 1, activeCount: 2, unreadCount: 1 });
    expect(db.tables.alerts[0]).toMatchObject({ readById: OWNER_ID, resolvedAt: null });
    expect((await read(cookie, { alerts: [first()] }).expect(200)).body).toMatchObject({ marked: 0, ignored: 1 });
    const stale = { id: db.tables.alerts[1]?.id, version: 7 };
    expect((await read(cookie, { alerts: [stale] }).expect(200)).body).toMatchObject({ marked: 0, unreadCount: 1 });
  });

  const id = UNKNOWN_ID;
  it.each([
    ['no body', {}],
    ['an empty list', { alerts: [] }],
    ['not a list', { alerts: { id, version: 1 } }],
    ['a null item', { alerts: [null] }],
    ['a bad id', { alerts: [{ id: "' OR 1=1 --", version: 1 }] }],
    ['no version', { alerts: [{ id }] }],
    ['a text version', { alerts: [{ id, version: '1' }] }],
    ['version 0', { alerts: [{ id, version: 0 }] }],
    ['an oversized version', { alerts: [{ id, version: 2_147_483_648 }] }],
    [
      'a repeated id',
      {
        alerts: [
          { id, version: 1 },
          { id: id.toUpperCase(), version: 2 },
        ],
      },
    ],
    ['more than 1000 items', { alerts: Array.from({ length: 1001 }, () => ({ id, version: 1 })) }],
    ['an unknown item field', { alerts: [{ id, version: 1, readById: OWNER_ID }] }],
    ['an unknown body field', { alerts: [{ id, version: 1 }], readAt: 'now' }],
  ])('400 for %s', async (_name, body) => {
    const res = await read(await login(), body);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toMatch(/stack|prisma|select/i);
    allUnread();
  });

  it('accepts the largest allowed request', async () => {
    const alerts = Array.from({ length: 1000 }, (_, n) => ({
      id: `0190a000-0000-7000-9000-${n.toString(16).padStart(12, '0')}`,
      version: 1,
    }));
    expect((await read(await login(), { alerts })).body).toMatchObject({ marked: 0, ignored: 1000 });
  });

  it('logs ids and counts only', async () => {
    await read(await login(), { alerts: [first()] }).expect(200);
    expect(logged.some((l) => l.includes('stock_alerts_read count=1'))).toBe(true);
    expect(logged.filter((l) => l.includes('stock_alert')).join('\n')).not.toMatch(/Flour|Eggs|@/);
  });
});
