/**
 * SM-TIME-01 Gate C: live PostgreSQL UTC verification. SEPARATE APPROVAL REQUIRED (approved 2026-12-25).
 *
 * restaurant_test only, as restaurant_app (identity verified before any operation). Every write happens inside a
 * transaction that is always rolled back; no background job is started (no Nest application, no relay task, no
 * reconciler); the relay publisher is a stub that fails the test if called; no AWS call. A read-only fingerprint of every
 * application table is compared before and after. Evidence (no credentials, no record contents) goes to
 * SMTIME_GATE_C_REPORT when set.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { type INestApplication, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { uuidV7 } from '../../scripts/auth/uuid-v7.ts';
import { hashSessionToken, SessionService } from '../../src/auth/session.service.js';
import type { AppConfig } from '../../src/config/env.validation.js';
import { DashboardService } from '../../src/dashboard/dashboard.service.js';
import { Prisma, PrismaClient } from '../../src/generated/prisma/client.js';
import { HealthController } from '../../src/health/health.controller.js';
import { HealthService } from '../../src/health/health.service.js';
import { LEASE_MS, OutboxRelayService } from '../../src/notifications/outbox-relay.service.js';
import type { SqsPublisher } from '../../src/notifications/sqs-publisher.js';
import { PrismaService, runtimePoolConfig } from '../../src/prisma/prisma.service.js';
import {
  assertUtcSession,
  isUtcSessionError,
  UTC_SESSION_ERROR,
  utcPoolConfig,
  utcSessionConfig,
} from '../../src/prisma/utc-session.js';
import { connectIsolated, isolatedUrl } from './isolated-db.ts';

const RUN = `zz-smtime-c-${randomBytes(4).toString('hex')}`;
const KARACHI = '-c TimeZone=Asia/Karachi';
const TABLES = [
  'users', 'staff_setup_tokens', 'staff_sessions', 'restaurant_tables', 'menu_categories', 'menu_items',
  'ingredients', 'recipe_ingredients', 'orders', 'order_items', 'order_ingredient_requirements',
  'inventory_movements', 'stock_alerts', 'notification_outbox', 'payments',
] as const;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const report = (line: string): void => {
  const target = process.env.SMTIME_GATE_C_REPORT;
  if (target !== undefined && target !== '') appendFileSync(target, `${line}\n`);
};
const configOf = (values: Record<string, unknown>) =>
  ({ get: (key: string) => values[key] }) as unknown as ConfigService<AppConfig, true>;
class Rollback extends Error {}
type Tx = Prisma.TransactionClient;

describe('SM-TIME-01 Gate C (restaurant_app @ restaurant_test, UTC sessions)', () => {
  let prisma: PrismaService;
  let checker: PrismaClient;
  let userId = '';
  let activeUserId = '';
  let tableId = '';
  let dishId = '';
  let before = '';
  const extraClients: { $disconnect: () => Promise<void> }[] = [];

  async function fingerprint(): Promise<string> {
    const parts: string[] = [];
    for (const table of TABLES) {
      const [row] = await checker.$queryRaw<{ n: string; h: string | null }[]>(Prisma.sql`
        SELECT count(*)::text AS n, md5(string_agg(x, ',' ORDER BY x)) AS h
          FROM (SELECT row_to_json(t)::text AS x FROM ${Prisma.raw(`"${table}"`)} t) s`);
      parts.push(`${table}:${row?.n ?? '?'}:${row?.h ?? '-'}`);
    }
    return parts.join('|');
  }

  /** Runs fn in one interactive transaction that is ALWAYS rolled back. */
  async function inRollback<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    let result: T | undefined;
    let done = false;
    await prisma
      .$transaction(
        async (tx) => {
          result = await fn(tx);
          done = true;
          throw new Rollback();
        },
        { maxWait: 10_000, timeout: 60_000 },
      )
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- assigned inside the callback
    if (!done) throw new Error('rollback block did not finish');
    return result as T;
  }

  /** A client facade whose $transaction joins the open rollback transaction. */
  const joined = (tx: Tx, overrides: Record<string, unknown> = {}) =>
    new Proxy(tx, {
      get(target, prop) {
        if (prop in overrides) return overrides[prop as string];
        if (prop === '$transaction') return (fn: (t: Tx) => Promise<unknown>) => fn(joined(tx, overrides));
        const value: unknown = Reflect.get(target, prop);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as unknown as PrismaService;

  beforeAll(async () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    checker = await connectIsolated(); // destination guard: restaurant_app @ restaurant_test, else refuses
    prisma = new PrismaService(configOf({ DATABASE_URL: isolatedUrl() }));
    const [who] = await prisma.$queryRaw<{ role: string; db: string; tz: string }[]>`
      SELECT current_user::text AS role, current_database() AS db, current_setting('TimeZone') AS tz`;
    if (who?.role !== 'restaurant_app' || who.db !== 'restaurant_test') {
      await prisma.$disconnect();
      throw new Error('Refusing to run: the runtime client is not restaurant_app @ restaurant_test');
    }
    report(`IDENTITY role=${who.role} db=${who.db} tz=${who.tz}`);
    const users = await prisma.user.findMany({ select: { id: true, isActive: true }, orderBy: { createdAt: 'asc' } });
    userId = users[0]?.id ?? '';
    activeUserId = users.find((u) => u.isActive)?.id ?? '';
    const table = await prisma.restaurantTable.findFirst({ where: { number: 8999, label: 'zz-f12-fixture' } });
    const dish = await prisma.menuItem.findFirst({ where: { name: 'zz-f12-fixture dish' }, select: { id: true } });
    if (userId === '' || activeUserId === '' || !table || !dish) throw new Error('Refusing to run: fixtures missing');
    tableId = table.id;
    dishId = dish.id;
    before = await fingerprint();
  }, 60_000);

  afterAll(async () => {
    for (const client of extraClients) await client.$disconnect().catch(() => undefined);
    const after = await fingerprint();
    report(`DATA PRESERVATION fingerprint unchanged=${String(after === before)} (${String(TABLES.length)} tables)`);
    await prisma.$disconnect().catch(() => undefined);
    await checker.$disconnect();
    expect(after).toBe(before);
  }, 60_000);

  it('runtime pool: max 10, distinct physical connections all UTC, reuse, cleanup without leaks', async () => {
    const config = runtimePoolConfig(isolatedUrl());
    expect(config).toMatchObject({ max: 10, options: '-c TimeZone=UTC', application_name: 'restaurant-portal-api' });
    const wave = () =>
      Promise.all(
        Array.from({ length: 16 }, () =>
          prisma.$queryRaw<{ pid: number; tz: string }[]>`
            SELECT pg_backend_pid() AS pid, current_setting('TimeZone') AS tz, pg_sleep(0.4)::text AS s`,
        ),
      );
    const first = (await wave()).map((rows) => rows[0]);
    const pids = new Set(first.map((r) => r?.pid));
    expect(first.every((r) => r?.tz === 'UTC')).toBe(true);
    expect(pids.size).toBeGreaterThanOrEqual(2);
    expect(pids.size).toBeLessThanOrEqual(10);
    const second = (await wave()).map((rows) => rows[0]);
    expect(second.every((r) => r?.tz === 'UTC' && pids.has(r.pid))).toBe(true); // reused, no new connection
    const list = [...pids].filter((p): p is number => p !== undefined);
    const [seen] = await checker.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE pid = ANY(${list}::int[]) AND application_name = 'restaurant-portal-api' AND usename = 'restaurant_app'`;
    expect(seen?.n).toBe(list.length);
    report(`POOL requests=32 (2 waves of 16) distinctPhysicalConnections=${String(pids.size)} allUTC=true reusedInWave2=true`);

    await prisma.$disconnect();
    let left = -1;
    for (let i = 0; i < 20 && left !== 0; i += 1) {
      await sleep(250);
      const [row] = await checker.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ANY(${list}::int[])`;
      left = row?.n ?? -1;
    }
    expect(left).toBe(0);
    const [again] = await prisma.$queryRaw<{ tz: string; pid: number }[]>`
      SELECT current_setting('TimeZone') AS tz, pg_backend_pid() AS pid`;
    expect(again?.tz).toBe('UTC');
    expect(pids.has(again?.pid)).toBe(false); // a new pool after disconnect: fresh connection, still UTC
    report(`POOL cleanup: ${String(list.length)} connections closed after $disconnect (0 left); reconnect after disconnect UTC`);
  }, 60_000);

  it('dedicated pool: destroyed connection is replaced by a new UTC one; fresh pool UTC; LOCAL vs session SET', async () => {
    const make = () =>
      new pg.Pool(utcPoolConfig(isolatedUrl(), { max: 1, application_name: 'smtime-gate-c-reconnect' }));
    const pool = make();
    const c1 = await pool.connect();
    const pid1 = (await c1.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
    c1.release(true); // close this test's own connection
    const r2 = (await pool.query<{ pid: number; tz: string }>(
      "SELECT pg_backend_pid() AS pid, current_setting('TimeZone') AS tz",
    )).rows[0];
    expect(r2?.tz).toBe('UTC');
    expect(r2?.pid).not.toBe(pid1);

    // SET LOCAL ends with the transaction; a plain SET would persist on the pooled connection (not prevented by onConnect).
    const c = await pool.connect();
    await c.query('BEGIN');
    await c.query("SET LOCAL TimeZone = 'Asia/Karachi'");
    const inside = (await c.query<{ tz: string }>("SELECT current_setting('TimeZone') AS tz")).rows[0]?.tz;
    await c.query('ROLLBACK');
    const afterLocal = (await c.query<{ tz: string }>("SELECT current_setting('TimeZone') AS tz")).rows[0]?.tz;
    await c.query("SET TimeZone = 'Asia/Karachi'");
    const persisted = (await c.query<{ tz: string }>("SELECT current_setting('TimeZone') AS tz")).rows[0]?.tz;
    c.release(true); // never return a mutated connection to the pool
    expect([inside, afterLocal, persisted]).toEqual(['Asia/Karachi', 'UTC', 'Asia/Karachi']);
    expect(pool.totalCount).toBe(0);
    await pool.end();

    const fresh = make();
    expect((await fresh.query<{ tz: string }>("SELECT current_setting('TimeZone') AS tz")).rows[0]?.tz).toBe('UTC');
    await fresh.end();
    expect(fresh.totalCount).toBe(0);

    report('RECONNECT destroyed connection replaced (new pid, UTC); fresh pool UTC; SET LOCAL reverts, plain SET persists');
    report('SESSION MUTATION: static src scan moved to the offline suite (src/prisma/utc-session.spec.ts, Gate E)');
  }, 60_000);

  it('stored instants are correct (database-side epochs) for every write and read path', async () => {
    const T1 = new Date('2026-06-15T12:34:56.789Z');
    const T2 = new Date('2026-06-16T00:00:00.001Z');
    const result = await inRollback(async (tx) => {
      // 1. explicit JavaScript dates through Prisma
      const explicit = await tx.staffSession.create({
        data: { userId, tokenHash: randomBytes(32).toString('hex'), createdAt: T1, lastSeenAt: T1, expiresAt: T2 },
        select: { id: true, revokedAt: true },
      });
      const [e] = await tx.$queryRaw<Record<string, string | boolean>[]>`
        SELECT (extract(epoch FROM created_at) * 1000)::bigint::text AS c, (extract(epoch FROM expires_at) * 1000)::bigint::text AS x,
               to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS u, created_at::text AS t,
               revoked_at IS NULL AS n FROM staff_sessions WHERE id = ${explicit.id}::uuid`;
      // 2. Prisma-generated default (client-side now()) and the UUIDv7 creation instant
      const t0 = Date.now();
      const token = await tx.staffSetupToken.create({
        data: { userId, tokenHash: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + 3_600_000) },
        select: { id: true, createdAt: true },
      });
      const t1 = Date.now();
      const [d] = await tx.$queryRaw<{ c: string; u: string }[]>`
        SELECT (extract(epoch FROM created_at) * 1000)::bigint::text AS c,
               ('x' || substr(replace(id::text, '-', ''), 1, 12))::bit(48)::bigint::text AS u
          FROM staff_setup_tokens WHERE id = ${token.id}::uuid`;
      // 3. database-generated CURRENT_TIMESTAMP / now(), read back by Prisma
      const dbId = uuidV7();
      await tx.$executeRaw`
        INSERT INTO staff_sessions (id, user_id, token_hash, expires_at)
        VALUES (${dbId}::uuid, ${userId}::uuid, ${randomBytes(32).toString('hex')}, now() + interval '1 hour')`;
      const dbRow = await tx.staffSession.findUniqueOrThrow({ where: { id: dbId }, select: { createdAt: true, expiresAt: true } });
      const [g] = await tx.$queryRaw<{ c: string; now: string }[]>`
        SELECT (extract(epoch FROM created_at) * 1000)::bigint::text AS c,
               (extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now
          FROM staff_sessions WHERE id = ${dbId}::uuid`;
      // 4. raw SQL with a bound JavaScript date
      const [b] = await tx.$queryRaw<{ c: string }[]>`SELECT (extract(epoch FROM ${T1}::timestamptz) * 1000)::bigint::text AS c`;
      // 5. microseconds written by SQL, read by Prisma (JavaScript dates hold milliseconds)
      const microId = uuidV7();
      await tx.$executeRaw`
        INSERT INTO staff_sessions (id, user_id, token_hash, expires_at)
        VALUES (${microId}::uuid, ${userId}::uuid, ${randomBytes(32).toString('hex')},
                ${'2027-06-15 12:34:56.789123+00'}::timestamptz)`;
      const micro = await tx.staffSession.findUniqueOrThrow({ where: { id: microId }, select: { expiresAt: true } });
      const [m] = await tx.$queryRaw<{ u: string }[]>`
        SELECT to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS u FROM staff_sessions WHERE id = ${microId}::uuid`;
      return { e, explicit, d, t0, t1, token, dbRow, g, b, micro, m };
    });
    const { e, explicit, d, t0, t1, token, dbRow, g, b, micro, m } = result;
    expect(e).toEqual({ c: String(T1.getTime()), x: String(T2.getTime()), u: '2026-06-15T12:34:56.789000Z', t: '2026-06-15 12:34:56.789+00', n: true });
    expect(explicit.revokedAt).toBeNull();
    const dc = Number(d?.c);
    expect(dc).toBeGreaterThanOrEqual(t0 - 1);
    expect(dc).toBeLessThanOrEqual(t1 + 1);
    expect(token.createdAt.getTime()).toBe(dc);
    expect(Math.abs(dc - Number(d?.u))).toBeLessThan(2_000);
    expect(Math.abs(dbRow.createdAt.getTime() - Number(g?.c))).toBeLessThanOrEqual(1);
    expect(Math.abs(Number(g?.now) - Date.now())).toBeLessThan(5_000);
    expect(Math.abs(dbRow.expiresAt.getTime() - (dbRow.createdAt.getTime() + 3_600_000))).toBeLessThanOrEqual(1);
    expect(b?.c).toBe(String(T1.getTime()));
    expect(micro.expiresAt.toISOString()).toBe('2027-06-15T12:34:56.789Z');
    expect(m?.u).toBe('2027-06-15T12:34:56.789123');

    // 6. direct node-postgres client (own parser) in a rolled-back transaction, and a historical row read both ways
    const direct = new pg.Client({ ...utcSessionConfig(isolatedUrl()), application_name: 'smtime-gate-c-direct' });
    await direct.connect();
    try {
      await assertUtcSession(direct);
      await direct.query('BEGIN');
      const id = uuidV7();
      await direct.query(
        'INSERT INTO staff_sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at) VALUES ($1, $2, $3, $4, $4, $5)',
        [id, userId, randomBytes(32).toString('hex'), T1, T2],
      );
      const row = (await direct.query<{ created_at: Date; c: string }>(
        'SELECT created_at, (extract(epoch FROM created_at) * 1000)::bigint::text AS c FROM staff_sessions WHERE id = $1',
        [id],
      )).rows[0];
      await direct.query('ROLLBACK');
      expect(row?.created_at.getTime()).toBe(T1.getTime());
      expect(row?.c).toBe(String(T1.getTime()));
      const hist = (await direct.query<{ id: string; created_at: Date }>(
        'SELECT id::text AS id, created_at FROM payments ORDER BY id LIMIT 1',
      )).rows[0];
      if (hist !== undefined) {
        const viaPrisma = await prisma.payment.findUniqueOrThrow({ where: { id: hist.id }, select: { createdAt: true } });
        expect(viaPrisma.createdAt.getTime()).toBe(hist.created_at.getTime()); // both now read the stored instant
      }
    } finally {
      await direct.end();
    }
    report('ROUND TRIP explicit JS date exact (epoch, microsecond text, +00 text); Prisma default = UUIDv7 instant (<2 s);');
    report('  database now() read by Prisma exact (<=1 ms); bound JS parameter exact; SQL microseconds kept in PostgreSQL,');
    report('  Prisma read truncates to ms; NULL preserved; node-postgres direct write/read exact; historical row: Prisma = pg');
  }, 60_000);

  it('fail-closed: non-UTC connections are refused and closed; real Prisma wrapping recognised; startup and readiness', async () => {
    // Dedicated non-UTC pool with the on-connect check.
    const bad = new pg.Pool({
      connectionString: isolatedUrl(),
      options: KARACHI,
      onConnect: assertUtcSession as unknown as pg.PoolConfig['onConnect'],
      application_name: 'smtime-gate-c-nonutc',
      max: 1,
    });
    await expect(bad.query('SELECT 1')).rejects.toThrow(UTC_SESSION_ERROR);
    expect(bad.totalCount).toBe(0);
    await bad.end();

    // Real Prisma wrapping of the refusal.
    const refused = new PrismaClient({
      adapter: new PrismaPg({
        connectionString: isolatedUrl(),
        options: KARACHI,
        onConnect: assertUtcSession as unknown as pg.PoolConfig['onConnect'],
        application_name: 'smtime-gate-c-nonutc-prisma',
        max: 1,
      }),
    });
    extraClients.push(refused);
    let caught: unknown = null;
    await refused.$queryRaw`SELECT 1`.catch((error: unknown) => {
      caught = error;
    });
    const chain: string[] = [];
    let cur: unknown = caught;
    for (let i = 0; i < 5 && cur !== null && cur !== undefined; i += 1) {
      const name = cur instanceof Error ? cur.constructor.name : typeof cur;
      const code = typeof cur === 'object' && 'code' in cur ? String(cur.code) : '-';
      const msg = cur instanceof Error ? cur.message.replace(/\s+/g, ' ').slice(0, 160) : '';
      chain.push(`${name}[code=${code}] "${msg}"`);
      cur = typeof cur === 'object' && 'cause' in cur ? cur.cause : undefined;
    }
    report(`PRISMA WRAPPING ${chain.join(' <- ')}`);
    expect(JSON.stringify(chain)).not.toMatch(/password|restaurant_app:|@127|@localhost/i);
    expect(isUtcSessionError(caught)).toBe(true);

    // Non-UTC session without the hook: the startup check must refuse on the reported value.
    const noHook = new PrismaClient({
      adapter: new PrismaPg({ connectionString: isolatedUrl(), options: KARACHI, application_name: 'smtime-gate-c-nohook', max: 1 }),
    });
    extraClients.push(noHook);

    const startup = (source: PrismaClient) => {
      const service = new PrismaService(configOf({ DATABASE_URL: isolatedUrl() }));
      extraClients.push(service);
      Object.defineProperty(service, '$queryRaw', { value: source.$queryRaw.bind(source) });
      return service.onModuleInit();
    };
    await expect(startup(refused)).rejects.toThrow(UTC_SESSION_ERROR);
    await expect(startup(noHook)).rejects.toThrow(UTC_SESSION_ERROR);
    await expect(prisma.onModuleInit()).resolves.toBeUndefined();

    // Genuinely unavailable database: lazy start kept, safe code logged, not classified as a time zone failure.
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const down = new URL(isolatedUrl());
    down.host = '127.0.0.1:1';
    const offline = new PrismaService(configOf({ DATABASE_URL: down.toString() }));
    extraClients.push(offline);
    await expect(offline.onModuleInit()).resolves.toBeUndefined();
    const warned = JSON.stringify(warn.mock.calls);
    expect(warned).toContain('Database not reachable at startup');
    expect(warned).not.toMatch(/password|restaurant_app:|127\.0\.0\.1:1/);
    report(`STARTUP refused (wrapped refusal) and refused (non-UTC value); UTC passes; unreachable db lazy: ${warned.slice(0, 140)}`);

    // Readiness through the real controller: 503 with the existing safe body; 200 with the UTC runtime client.
    const probe = async (client: unknown) => {
      const moduleRef = await Test.createTestingModule({
        controllers: [HealthController],
        providers: [HealthService, { provide: PrismaService, useValue: client }],
      }).compile();
      const app = moduleRef.createNestApplication<INestApplication<App>>({ logger: false });
      await app.init();
      try {
        return await request(app.getHttpServer()).get('/health');
      } finally {
        await app.close();
      }
    };
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    for (const client of [refused, noHook]) {
      const res = await probe({ $queryRaw: client.$queryRaw.bind(client) });
      expect(res.status).toBe(503);
      expect(Object.keys(res.body as object).sort()).toEqual(['database', 'status', 'timestamp']);
      expect(res.body).toMatchObject({ status: 'error', database: 'down' });
    }
    const ok = await probe(prisma);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: 'ok', database: 'up' });
    report('READINESS non-UTC (refused connection and non-UTC value) -> 503 {status,database,timestamp}; UTC -> 200');
  }, 90_000);

  it('Karachi midnight and payment boundaries through the F18 queries (rolled-back fixtures, mixed origins)', async () => {
    const config = configOf({ BUSINESS_TIMEZONE: 'Asia/Karachi' });
    const baseline = await new DashboardService(prisma, config).owner({ period: 'custom', from: '2025-03-10', to: '2025-03-11' });
    expect(baseline.financial.paidSales.current).toBe('0.00');

    const out = await inRollback(async (tx) => {
      const at = new Date();
      const order = async (total: string) =>
        (await tx.order.create({
          data: {
            tableId, trackingTokenHash: randomBytes(32).toString('hex'), subtotal: total, status: 'SERVED', paymentStatus: 'PAID',
            acceptedById: userId, acceptedAt: at, inventoryDeductedAt: at, readyById: userId, readyAt: at, servedById: userId, servedAt: at,
            items: { create: [{ menuItemId: dishId, nameSnapshot: `${RUN} dish`, unitPriceSnapshot: total, quantity: 1 }] },
          },
          select: { id: true },
        })).id;
      const pay = async (total: string, paidAt: Date) => {
        const orderId = await order(total);
        await tx.payment.create({ data: { orderId, subtotal: total, totalAmount: total, recordedById: userId, paidAt } });
      };
      await pay('100.00', new Date('2025-03-10T18:59:59.999Z')); // 23:59:59.999 Karachi, 10 March
      await pay('200.00', new Date('2025-03-10T19:00:00.000Z')); // 00:00:00.000 Karachi, 11 March
      const sqlOrder = await order('40.00'); // payment written by SQL with a database-side value and default created_at
      await tx.$executeRaw`
        INSERT INTO payments (id, order_id, subtotal, total_amount, recorded_by_id, paid_at)
        VALUES (${uuidV7()}::uuid, ${sqlOrder}::uuid, ${'40.00'}::numeric, ${'40.00'}::numeric, ${userId}::uuid,
                ${'2025-03-10 23:30:00+05'}::timestamptz)`;
      const facade = joined(tx, {
        $executeRaw: (s: TemplateStringsArray, ...v: unknown[]) =>
          s.join('?') === 'SET TRANSACTION READ ONLY' ? Promise.resolve(0) : tx.$executeRaw(s, ...v),
        $queryRaw: (s: TemplateStringsArray, ...v: unknown[]) =>
          s.join('?').includes('transaction_isolation')
            ? Promise.resolve([{ isolation: 'repeatable read', read_only: 'on' }])
            : tx.$queryRaw(s, ...v),
      });
      const svc = new DashboardService(facade, config);
      const day10 = await svc.owner({ period: 'custom', from: '2025-03-10', to: '2025-03-10' });
      const day11 = await svc.owner({ period: 'custom', from: '2025-03-11', to: '2025-03-11' });
      const both = await svc.owner({ period: 'custom', from: '2025-03-10', to: '2025-03-11' });
      const grouped = await tx.$queryRaw<{ total: string; day: string }[]>`
        SELECT total_amount::text AS total, to_char((paid_at AT TIME ZONE 'Asia/Karachi')::date, 'YYYY-MM-DD') AS day
          FROM payments WHERE paid_at >= '2025-03-10' AND paid_at < '2025-03-12' ORDER BY paid_at`;
      return { day10, day11, both, grouped };
    });
    expect(out.day10.period).toMatchObject({ start: '2025-03-09T19:00:00.000Z', end: '2025-03-10T19:00:00.000Z' });
    expect(out.day10.financial.paidSales.current).toBe('140.00'); // 23:59:59.999 and the SQL-written 23:30 payment
    expect(out.day10.financial.paidOrders.current).toBe(2);
    expect(out.day11.financial.paidSales.current).toBe('200.00'); // exactly 00:00:00.000: start inclusive
    expect(out.both.salesChart.days).toEqual([
      { date: '2025-03-10', paidSales: '140.00' },
      { date: '2025-03-11', paidSales: '200.00' },
    ]);
    expect(out.grouped).toEqual([
      { total: '40.00', day: '2025-03-10' },
      { total: '100.00', day: '2025-03-10' },
      { total: '200.00', day: '2025-03-11' },
    ]);
    report('BOUNDARIES 10 Mar Karachi = 140.00 (23:59:59.999 JS + 23:30 SQL value), 11 Mar = 200.00 (00:00:00.000, start');
    report('  inclusive, previous end exclusive); hour-bucket chart and AT TIME ZONE grouping agree; baseline 0.00');
  }, 60_000);

  it('AT TIME ZONE grouping vs hour buckets across zones (non-whole-hour offsets, DST)', async () => {
    const zones = ['Asia/Karachi', 'Asia/Kolkata', 'Asia/Kathmandu', 'America/New_York', 'Europe/London', 'Australia/Adelaide', 'Australia/Lord_Howe'];
    const offsetMinutes = (zone: string, instant: Date) => {
      const part = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
        .formatToParts(instant).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
      const m = /GMT([+-])(\d{2}):?(\d{2})?/.exec(part);
      return m === null ? 0 : (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0));
    };
    const localDate = (zone: string, instant: Date) =>
      new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
    const verdicts: string[] = [];
    let compared = 0;
    for (const zone of zones) {
      const residues = new Set<number>();
      for (let t = Date.UTC(2020, 0, 1); t < Date.UTC(2031, 0, 1); t += 6 * 3_600_000) {
        residues.add(((offsetMinutes(zone, new Date(t)) % 60) + 60) % 60);
      }
      verdicts.push(`${zone}:${residues.size === 1 ? 'hour-buckets exact' : 'hour-buckets NOT exact'}`);
      // PostgreSQL AT TIME ZONE vs ICU, every 15 minutes over the 2025 DST days and a normal day
      const instants: Date[] = [];
      for (const day of ['2025-03-09', '2025-04-06', '2025-10-05', '2025-11-02', '2025-03-30', '2025-10-26', '2025-06-15']) {
        const base = Date.parse(`${day}T00:00:00Z`) - 18 * 3_600_000;
        for (let k = 0; k < 4 * 60; k += 1) instants.push(new Date(base + k * 15 * 60_000));
      }
      const rows = await prisma.$queryRaw<{ d: string }[]>`
        SELECT to_char((x AT TIME ZONE ${zone})::date, 'YYYY-MM-DD') AS d FROM unnest(${instants}::timestamptz[]) WITH ORDINALITY AS u(x, i) ORDER BY i`;
      rows.forEach((row, i) => {
        const instant = instants[i];
        if (instant !== undefined) expect(row.d).toBe(localDate(zone, instant));
      });
      compared += rows.length;
    }
    expect(verdicts).toContain('Australia/Lord_Howe:hour-buckets NOT exact');
    expect(verdicts).toContain('Asia/Kathmandu:hour-buckets exact');
    report(`GROUPING AT TIME ZONE = ICU local date for ${String(compared)} instants (7 zones, DST days); ${verdicts.join(', ')}`);
  }, 90_000);

  it('authentication expiry and notification scheduling with controlled times (rolled back, nothing published)', async () => {
    const N0 = new Date('2026-06-15T10:00:00.000Z');
    const min = 60_000;
    const publisher = { publish: vi.fn(() => Promise.reject(new Error('publish must not be called'))) };
    const out = await inRollback(async (tx) => {
      const sessions = new SessionService(joined(tx), configOf({ SESSION_ABSOLUTE_TTL_MINUTES: 30, SESSION_IDLE_TIMEOUT_MINUTES: 10 }));
      const idle = await sessions.create(activeUserId, N0);
      const idleResult = [
        (await sessions.validate(idle.token, new Date(N0.getTime() + 10 * min - 1))) !== null,
        (await sessions.validate(idle.token, new Date(N0.getTime() + 20 * min))) !== null, // 10 min idle after the touch
      ];
      const abs = await sessions.create(activeUserId, N0);
      const absResult: boolean[] = [];
      for (const m of [9, 18, 27]) absResult.push((await sessions.validate(abs.token, new Date(N0.getTime() + m * min))) !== null);
      absResult.push((await sessions.validate(abs.token, new Date(N0.getTime() + 30 * min - 1))) !== null);
      absResult.push((await sessions.validate(abs.token, new Date(N0.getTime() + 30 * min))) !== null);
      const [stored] = await tx.$queryRaw<{ x: string; seen: string }[]>`
        SELECT (extract(epoch FROM expires_at) * 1000)::bigint::text AS x, (extract(epoch FROM last_seen_at) * 1000)::bigint::text AS seen
          FROM staff_sessions WHERE token_hash = ${hashSessionToken(abs.token)}`;

      // Setup token with a database-generated expiry: the JavaScript comparison used by StaffService is now right.
      const tokenId = uuidV7();
      await tx.$executeRaw`
        INSERT INTO staff_setup_tokens (id, user_id, token_hash, expires_at)
        VALUES (${tokenId}::uuid, ${userId}::uuid, ${randomBytes(32).toString('hex')}, now() + interval '1 hour')`;
      const setup = await tx.staffSetupToken.findUniqueOrThrow({ where: { id: tokenId }, select: { expiresAt: true } });

      // Outbox: own alert + event, available before every existing event.
      const name = `${RUN} ingredient`;
      const ingredient = await tx.ingredient.create({
        data: { name, nameKey: name.toLowerCase(), unit: 'G', stockQuantity: '5', minimumStock: '10' },
        select: { id: true },
      });
      const alert = await tx.stockAlert.create({
        data: { ingredientId: ingredient.id, openKey: ingredient.id, severity: 'LOW_STOCK' },
        select: { id: true },
      });
      const [earliest] = await tx.$queryRaw<{ t: Date | null }[]>`
        SELECT min(available_at) AS t FROM notification_outbox WHERE status = 'PENDING'`;
      const first = new Date(Math.min(Date.parse('2020-01-01T00:00:00Z'), (earliest?.t?.getTime() ?? Infinity) - 86_400_000));
      const event = await tx.notificationOutbox.create({
        data: { alertId: alert.id, severity: 'LOW_STOCK', activatedAt: new Date(Date.now() - 23 * 60 * min), availableAt: first },
        select: { id: true },
      });
      const relay = new OutboxRelayService(joined(tx), publisher as unknown as SqsPublisher, configOf({ STOCK_EMAIL_ENABLED: true, NODE_ENV: 'test' }));
      const r = relay as unknown as {
        claim: (token: string) => Promise<{ id: string; attempts: number; activated_at: Date } | null>;
        review: (e: unknown, token: string) => Promise<{ kind: string; code?: string }>;
        fail: (e: unknown, token: string, code: string) => Promise<string>;
      };
      const tokenA = crypto.randomUUID();
      const claimedAt = Date.now();
      const claimed = await r.claim(tokenA);
      const [lease] = await tx.$queryRaw<{ l: string }[]>`
        SELECT (extract(epoch FROM lease_until) * 1000)::bigint::text AS l FROM notification_outbox WHERE id = ${event.id}::uuid`;
      const leased = await r.claim(crypto.randomUUID()); // fixture still leased: must not be claimed again
      await tx.$executeRaw`UPDATE notification_outbox SET lease_until = ${new Date(Date.now() - 1)}::timestamptz WHERE id = ${event.id}::uuid`;
      const expiredLease = await r.claim(tokenA);
      const fresh = await r.review(claimed, tokenA); // 23 h old: not expired
      const failed = await r.fail({ ...claimed, attempts: 1 }, tokenA, 'GATE_C_TEST');
      const [retry] = await tx.$queryRaw<{ a: string; status: string; lease: boolean }[]>`
        SELECT (extract(epoch FROM available_at) * 1000)::bigint::text AS a, status::text AS status, lease_token IS NULL AS lease
          FROM notification_outbox WHERE id = ${event.id}::uuid`;
      const failedAt = Date.now();
      await tx.$executeRaw`UPDATE notification_outbox SET activated_at = ${new Date(Date.now() - 24 * 60 * min - 1_000)}::timestamptz,
                             lease_token = ${tokenA}::uuid, lease_until = ${new Date(Date.now() + LEASE_MS)}::timestamptz WHERE id = ${event.id}::uuid`;
      const old = await r.review({ ...claimed, activated_at: new Date(Date.now() - 24 * 60 * min - 1_000) }, tokenA);
      return { idleResult, absResult, stored, setup, claimed, claimedAt, lease, leased, expiredLease, fresh, failed, retry, failedAt, old, eventId: event.id };
    });
    expect(out.idleResult).toEqual([true, false]);
    expect(out.absResult).toEqual([true, true, true, true, false]);
    expect(out.stored?.x).toBe(String(N0.getTime() + 30 * min));
    expect(out.stored?.seen).toBe(String(N0.getTime() + 30 * min - 1)); // touched by the last valid request
    expect(Math.abs(out.setup.expiresAt.getTime() - (Date.now() + 60 * min))).toBeLessThan(120_000);
    expect(out.claimed?.id).toBe(out.eventId);
    expect(Math.abs(Number(out.lease?.l) - (out.claimedAt + LEASE_MS))).toBeLessThan(5_000);
    expect(out.leased?.id).not.toBe(out.eventId);
    expect(out.expiredLease?.id).toBe(out.eventId);
    expect(out.fresh.code).not.toBe('EXPIRED');
    expect(out.retry?.status).toBe('PENDING');
    expect(out.retry?.lease).toBe(true);
    const delay = Number(out.retry?.a) - out.failedAt;
    expect(delay).toBeGreaterThan(25_000); // backoff for attempt 1: 30-60 s
    expect(delay).toBeLessThanOrEqual(60_000);
    expect(out.old).toMatchObject({ kind: 'superseded', code: 'EXPIRED' });
    expect(publisher.publish).not.toHaveBeenCalled();
    report('AUTH session idle 10 min and absolute 30 min boundaries exact (stored epochs exact); setup token with database');
    report('  expiry read correctly (+1 h); customer order tracking has no time-based expiry (code review)');
    report(`SCHEDULING claim lease = now + 60 s (stored), leased event not re-claimed, expired lease re-claimed; retry`);
    report(`  backoff ${String(Math.round(delay / 1000))} s (30-60 s); 23 h old event not expired, 24 h + 1 s EXPIRED; publish never called`);
  }, 90_000);
});
