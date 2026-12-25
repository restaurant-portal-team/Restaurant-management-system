/**
 * SM-TIME-01 Gate E: live verification of timestamp-dependent behaviour on the corrected restaurant_test
 * (approved 2026-12-25).
 *
 * restaurant_test only, as restaurant_app (connectIsolated destination guard and identity check). Every write happens
 * inside a transaction that is always rolled back; no Nest application, relay task or reconciler is started; the
 * relay publisher is a stub that fails the test if called; no AWS call; Date is faked only inside the boundary blocks.
 * A read-only fingerprint of every application table is compared before and after. Evidence (no credentials, no
 * record contents) goes to SMTIME_GATE_E_REPORT when set.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { BadRequestException, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import pg from 'pg';
import { uuidV7 } from '../../scripts/auth/uuid-v7.ts';
import {
  eligibleEvents,
  reactivatedCredentials,
  usableCredentials,
} from '../../scripts/db/smtime/integrity.ts';
import { SessionService } from '../../src/auth/session.service.js';
import type { AppConfig } from '../../src/config/env.validation.js';
import { parsePlainDate, startOfBusinessDay } from '../../src/dashboard/business-time.js';
import { DashboardService } from '../../src/dashboard/dashboard.service.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { InventoryService } from '../../src/inventory/inventory.service.js';
import { EVENT_MAX_AGE_MS, LEASE_MS, MAX_ATTEMPTS, OutboxRelayService } from '../../src/notifications/outbox-relay.service.js';
import type { SqsPublisher } from '../../src/notifications/sqs-publisher.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { utcSessionConfig } from '../../src/prisma/utc-session.js';
import { hashSetupToken } from '../../src/staff/setup-token.js';
import { StaffService } from '../../src/staff/staff.service.js';
import { connectIsolated, isolatedUrl } from './isolated-db.ts';

const RUN = `zz-smtime-e-${randomBytes(4).toString('hex')}`;
const TABLES = [
  'users', 'staff_setup_tokens', 'staff_sessions', 'restaurant_tables', 'menu_categories', 'menu_items',
  'ingredients', 'recipe_ingredients', 'orders', 'order_items', 'order_ingredient_requirements',
  'inventory_movements', 'stock_alerts', 'notification_outbox', 'payments',
] as const;
const MIN = 60_000;
const HOUR = 60 * MIN;
const report = (line: string): void => {
  const target = process.env.SMTIME_GATE_E_REPORT;
  if (target !== undefined && target !== '') appendFileSync(target, `${line}\n`);
};
const configOf = (values: Record<string, unknown>) =>
  ({ get: (key: string) => values[key] }) as unknown as ConfigService<AppConfig, true>;
/** Independent local date (ICU), never the application's helpers. */
const localDate = (zone: string, instant: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const cents = (text: string) => BigInt(text.replace('.', ''));
class Rollback extends Error {}
type Tx = Prisma.TransactionClient;

describe('SM-TIME-01 Gate E (restaurant_app @ restaurant_test, corrected data)', () => {
  let prisma: PrismaService;
  let checker: Awaited<ReturnType<typeof connectIsolated>>;
  let activeUserId = '';
  let tableId = '';
  let categoryId = '';
  let dishId = '';
  let before = '';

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
        { maxWait: 10_000, timeout: 120_000 },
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

  /** The dashboard's own read-only snapshot settings, answered inside the rollback transaction. */
  const dashboardFacade = (tx: Tx) =>
    joined(tx, {
      $executeRaw: (s: TemplateStringsArray, ...v: unknown[]) =>
        s.join('?') === 'SET TRANSACTION READ ONLY' ? Promise.resolve(0) : tx.$executeRaw(s, ...v),
      $queryRaw: (s: TemplateStringsArray, ...v: unknown[]) =>
        s.join('?').includes('transaction_isolation')
          ? Promise.resolve([{ isolation: 'repeatable read', read_only: 'on' }])
          : tx.$queryRaw(s, ...v),
    });

  async function paidOrder(tx: Tx, paidAt: Date, lines: { dish: string; name: string; price: string; quantity: number }[]) {
    const total = lines.reduce((sum, l) => sum + cents(l.price) * BigInt(l.quantity), 0n);
    const text = `${String(total / 100n)}.${String(total % 100n).padStart(2, '0')}`;
    const at = new Date();
    const order = await tx.order.create({
      data: {
        tableId, trackingTokenHash: randomBytes(32).toString('hex'), subtotal: text, status: 'SERVED', paymentStatus: 'PAID',
        acceptedById: activeUserId, acceptedAt: at, inventoryDeductedAt: at, readyById: activeUserId, readyAt: at,
        servedById: activeUserId, servedAt: at,
        items: { create: lines.map((l) => ({ menuItemId: l.dish, nameSnapshot: l.name, unitPriceSnapshot: l.price, quantity: l.quantity })) },
      },
      select: { id: true },
    });
    await tx.payment.create({ data: { orderId: order.id, subtotal: text, totalAmount: text, recordedById: activeUserId, paidAt } });
  }

  beforeAll(async () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    checker = await connectIsolated(); // destination guard: restaurant_app @ restaurant_test, else refuses
    prisma = new PrismaService(configOf({ DATABASE_URL: isolatedUrl() }));
    const [who] = await prisma.$queryRaw<{ role: string; db: string; tz: string }[]>`
      SELECT current_user::text AS role, current_database() AS db, current_setting('TimeZone') AS tz`;
    if (who?.role !== 'restaurant_app' || who.db !== 'restaurant_test' || who.tz !== 'UTC') {
      await prisma.$disconnect();
      throw new Error('Refusing to run: the runtime client is not restaurant_app @ restaurant_test with UTC');
    }
    report(`IDENTITY role=${who.role} db=${who.db} tz=${who.tz}`);
    const active = await prisma.user.findFirst({ where: { isActive: true }, select: { id: true }, orderBy: { createdAt: 'asc' } });
    const table = await prisma.restaurantTable.findFirst({ where: { number: 8999, label: 'zz-f12-fixture' } });
    const dish = await prisma.menuItem.findFirst({ where: { name: 'zz-f12-fixture dish' }, select: { id: true, categoryId: true } });
    if (!active || !table || !dish) throw new Error('Refusing to run: fixtures missing');
    activeUserId = active.id;
    tableId = table.id;
    dishId = dish.id;
    categoryId = dish.categoryId;
    before = await fingerprint();
  }, 60_000);

  afterAll(async () => {
    vi.useRealTimers();
    const after = await fingerprint();
    report(`DATA PRESERVATION fingerprint unchanged=${String(after === before)} (${String(TABLES.length)} tables)`);
    await prisma.$disconnect().catch(() => undefined);
    await checker.$disconnect();
    expect(after).toBe(before);
  }, 60_000);

  it('F18 chart: AT TIME ZONE business dates through the real service in 7 zones (DST, non-whole-hour offsets)', async () => {
    const plan: { zone: string; days: string[]; hours: number[] }[] = [
      { zone: 'Asia/Karachi', days: ['2025-03-10'], hours: [24] },
      { zone: 'Asia/Kolkata', days: ['2025-03-10'], hours: [24] },
      { zone: 'Asia/Kathmandu', days: ['2025-03-10'], hours: [24] },
      { zone: 'America/New_York', days: ['2025-03-09', '2025-11-02'], hours: [23, 25] },
      { zone: 'Europe/London', days: ['2025-03-30', '2025-10-26'], hours: [23, 25] },
      { zone: 'Australia/Adelaide', days: ['2025-04-06', '2025-10-05'], hours: [25, 23] },
      { zone: 'Australia/Lord_Howe', days: ['2025-04-06', '2025-10-05'], hours: [24.5, 23.5] },
    ];
    const out = await inRollback(async (tx) => {
      const svc = (zone: string) => new DashboardService(dashboardFacade(tx), configOf({ BUSINESS_TIMEZONE: zone }));
      const queries = plan.flatMap(({ zone, days }) => days.map((day) => ({ zone, from: addDays(day, -1), to: addDays(day, 1) })));
      const baseline = [];
      for (const q of queries) baseline.push(await svc(q.zone).owner({ period: 'custom', from: q.from, to: q.to }));
      // Fixtures: last millisecond before local midnight, exactly midnight, last millisecond of the day, next midnight.
      const fixtures: { at: Date; amount: bigint }[] = [];
      const lengths: string[] = [];
      let k = 1n;
      for (const { zone, days, hours } of plan) {
        for (const [i, day] of days.entries()) {
          const s0 = startOfBusinessDay(parsePlainDate(day) ?? NaN, zone).getTime();
          const s1 = startOfBusinessDay(parsePlainDate(addDays(day, 1)) ?? NaN, zone).getTime();
          expect((s1 - s0) / HOUR).toBe(hours[i]); // DST and 30-minute shifts: day length from the zone rules
          expect(localDate(zone, new Date(s0))).toBe(day);
          expect(localDate(zone, new Date(s0 - 1))).toBe(addDays(day, -1));
          lengths.push(`${zone} ${day}=${String((s1 - s0) / HOUR)}h`);
          for (const t of [s0 - 1, s0, s1 - 1, s1]) {
            const amount = 100n + k;
            k += 1n;
            fixtures.push({ at: new Date(t), amount });
            const price = `${String(amount / 100n)}.${String(amount % 100n).padStart(2, '0')}`;
            await paidOrder(tx, new Date(t), [{ dish: dishId, name: `${RUN} chart`, price, quantity: 1 }]);
          }
        }
      }
      const after = [];
      for (const q of queries) after.push(await svc(q.zone).owner({ period: 'custom', from: q.from, to: q.to }));
      return { queries, baseline, after, fixtures, lengths };
    });
    let checked = 0;
    for (const [i, q] of out.queries.entries()) {
      const b = out.baseline[i];
      const a = out.after[i];
      if (b === undefined || a === undefined) throw new Error('missing dashboard result');
      // Independent expectation: every fixture whose ICU local date in this zone lies in [from, to].
      const expected = new Map<string, bigint>();
      for (const f of out.fixtures) {
        const d = localDate(q.zone, f.at);
        if (d >= q.from && d <= q.to) expected.set(d, (expected.get(d) ?? 0n) + f.amount);
      }
      expect(a.salesChart.days.map((d) => d.date)).toEqual([q.from, addDays(q.from, 1), q.to]); // chronological, zero days kept
      let total = 0n;
      for (const [j, day] of a.salesChart.days.entries()) {
        const delta = cents(day.paidSales) - cents(b.salesChart.days[j]?.paidSales ?? '0.00');
        expect(delta).toBe(expected.get(day.date) ?? 0n);
        total += delta;
        checked += 1;
      }
      expect(cents(a.financial.paidSales.current) - cents(b.financial.paidSales.current)).toBe(total); // chart = financial
    }
    report(`F18 CHART real service, 7 zones / ${String(out.queries.length)} windows / ${String(out.fixtures.length)} paid fixtures at`);
    report(`  local midnight -1 ms, 0, day end -1 ms, next midnight: ${String(checked)} chart days = ICU expectation; chart sum =`);
    report(`  paid sales; day lengths ${out.lengths.join(', ')}`);
  }, 120_000);

  it('F18 top dishes: an otherwise valid new dish ranks sixth by the deterministic tie-break and is not shown', async () => {
    const day = '2024-02-29';
    const out = await inRollback(async (tx) => {
      const svc = new DashboardService(dashboardFacade(tx), configOf({ BUSINESS_TIMEZONE: 'Asia/Karachi' }));
      const baseline = await svc.owner({ period: 'custom', from: day, to: day });
      const ids: string[] = [];
      for (let i = 0; i < 7; i += 1) {
        const name = `${RUN} rank ${String(i)}`;
        ids.push((await tx.menuItem.create({ data: { categoryId, name, nameKey: name, price: '1.00', isAvailable: false }, select: { id: true } })).id);
      }
      const sorted = [...ids].sort();
      // Five tied dishes and a sixth tied on quantity and gross: lost only on menu_item_id; a seventh loses on gross.
      const paidAt = new Date('2024-02-29T07:00:00.000Z'); // 12:00 Karachi
      for (const [i, id] of sorted.entries()) {
        const price = i === 6 ? '0.50' : '1.00';
        await paidOrder(tx, paidAt, [{ dish: id, name: `${RUN} rank dish ${String(i)}`, price, quantity: 10 }]);
      }
      const after = await svc.owner({ period: 'custom', from: day, to: day });
      return { baseline, after, sorted };
    });
    expect(out.baseline.topDishes).toEqual([]); // quiet day: only this run's dishes are ranked
    expect(out.after.topDishes).toEqual(
      [0, 1, 2, 3, 4].map((i) => ({ rank: i + 1, name: `${RUN} rank dish ${String(i)}`, quantity: 10, grossSales: '10.00' })),
    );
    expect(out.after.topDishes.find((d) => d.name === `${RUN} rank dish 5`)).toBeUndefined();
    expect(out.after.topDishes.find((d) => d.name === `${RUN} rank dish 6`)).toBeUndefined();
    report('F18 TOP DISHES 7 dishes, quantities tied: top five = the five smallest menu item ids (exact rank, quantity,');
    report('  gross, latest name); the tied sixth (largest id) and a lower-gross seventh are not shown');
  }, 120_000);

  it('setup tokens through StaffService.completeSetup: before, at and after expiry; used and invalidated tokens', async () => {
    const T = new Date('2026-12-25T12:00:00.000Z');
    const staff = (tx: Tx) => new StaffService(joined(tx), configOf({ CORS_ORIGINS: ['http://localhost:5173'] }));
    const password = `Ge-${randomBytes(12).toString('hex')}-Ok`;
    const out = await inRollback(async (tx) => {
      const pending = async (label: string) =>
        (await tx.user.create({
          data: { fullName: `${RUN} ${label}`, email: `${RUN}-${label}@example.test`, role: 'WAITER' },
          select: { id: true },
        })).id;
      const token = async (userId: string, expiresAt: Date, usedAt: Date | null = null) => {
        const raw = randomBytes(32).toString('base64url');
        await tx.staffSetupToken.create({
          data: { userId, tokenHash: hashSetupToken(raw), createdAt: new Date(T.getTime() - HOUR), expiresAt, usedAt },
        });
        return raw;
      };
      const attempt = async (raw: string) => {
        try {
          await staff(tx).completeSetup(raw, password);
          return 'accepted';
        } catch (error: unknown) {
          if (error instanceof BadRequestException) return 'rejected';
          throw error;
        }
      };
      const uBefore = await pending('before');
      const uAt = await pending('at');
      const uAfter = await pending('after');
      const uUsed = await pending('used');
      const tBefore = await token(uBefore, new Date(T.getTime() + 1));
      const tSibling = await token(uBefore, new Date(T.getTime() + HOUR)); // second link of the same account
      const tAt = await token(uAt, T);
      const tAfter = await token(uAfter, new Date(T.getTime() - 1));
      const tUsed = await token(uUsed, new Date(T.getTime() + HOUR), new Date(T.getTime() - MIN));
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(T);
      try {
        const results = {
          before: await attempt(tBefore), // expires 1 ms after now
          at: await attempt(tAt), // expires exactly now
          after: await attempt(tAfter), // expired 1 ms ago
          used: await attempt(tUsed),
          invalidated: await attempt(tSibling), // invalidated (expires_at = now) by the successful setup
        };
        const [sib] = await tx.$queryRaw<{ x: string }[]>`
          SELECT (extract(epoch FROM expires_at) * 1000)::bigint::text AS x FROM staff_setup_tokens WHERE token_hash = ${hashSetupToken(tSibling)}`;
        const users = await tx.user.findMany({ where: { id: { in: [uBefore, uAt, uAfter, uUsed] } }, select: { id: true, isActive: true } });
        return { results, sibling: sib?.x, activated: users.filter((u) => u.isActive).map((u) => u.id), uBefore };
      } finally {
        vi.useRealTimers();
      }
    });
    expect(out.results).toEqual({ before: 'accepted', at: 'rejected', after: 'rejected', used: 'rejected', invalidated: 'rejected' });
    expect(out.sibling).toBe(String(T.getTime())); // stored instant exact (UTC)
    expect(out.activated).toEqual([out.uBefore]);
    report('SETUP TOKEN completeSetup at a fixed instant: expiry +1 ms accepted; exactly at expiry, -1 ms, used and');
    report('  invalidated (sibling expires_at = setup instant, stored epoch exact) rejected with the generic 400');
  }, 120_000);

  it('sessions through SessionService.validate: idle and absolute boundaries exact, revoked and inactive refused', async () => {
    const N0 = new Date('2026-06-15T10:00:00.000Z');
    const out = await inRollback(async (tx) => {
      const sessions = new SessionService(joined(tx), configOf({ SESSION_ABSOLUTE_TTL_MINUTES: 30, SESSION_IDLE_TIMEOUT_MINUTES: 10 }));
      const ok = async (token: string, at: number) => (await sessions.validate(token, new Date(at))) !== null;
      const idleBefore = await sessions.create(activeUserId, N0);
      const idleAt = await sessions.create(activeUserId, N0);
      const absBefore = await sessions.create(activeUserId, N0);
      const absAt = await sessions.create(activeUserId, N0);
      const revoked = await sessions.create(activeUserId, N0);
      const inactiveUser = (await tx.user.create({
        data: { fullName: `${RUN} inactive`, email: `${RUN}-inactive@example.test`, role: 'WAITER' },
        select: { id: true },
      })).id;
      const inactive = await sessions.create(inactiveUser, N0);
      const keepAlive = async (token: string) => {
        for (const m of [9, 18, 27]) await ok(token, N0.getTime() + m * MIN);
      };
      const result = {
        idleBefore: await ok(idleBefore.token, N0.getTime() + 10 * MIN - 1),
        idleAt: await ok(idleAt.token, N0.getTime() + 10 * MIN),
        absBefore: (await keepAlive(absBefore.token), await ok(absBefore.token, N0.getTime() + 30 * MIN - 1)),
        absAt: (await keepAlive(absAt.token), await ok(absAt.token, N0.getTime() + 30 * MIN)),
        revoked: await (async () => {
          const s = await tx.staffSession.findFirstOrThrow({ where: { userId: activeUserId, createdAt: N0, revokedAt: null }, orderBy: { id: 'desc' } });
          await sessions.revoke(s.id, new Date(N0.getTime() + MIN));
          return ok(revoked.token, N0.getTime() + 2 * MIN);
        })(),
        inactive: await ok(inactive.token, N0.getTime() + MIN),
      };
      const [stored] = await tx.$queryRaw<{ c: string; x: string }[]>`
        SELECT (extract(epoch FROM min(created_at)) * 1000)::bigint::text AS c, (extract(epoch FROM max(expires_at)) * 1000)::bigint::text AS x
          FROM staff_sessions WHERE user_id = ${inactiveUser}::uuid`;
      return { result, stored };
    });
    expect(out.result).toEqual({ idleBefore: true, idleAt: false, absBefore: true, absAt: false, revoked: false, inactive: false });
    expect(out.stored).toEqual({ c: String(N0.getTime()), x: String(N0.getTime() + 30 * MIN) });
    report('SESSIONS idle 10 min: -1 ms valid, exactly 10 min refused; absolute 30 min: -1 ms valid, exactly 30 min refused;');
    report('  revoked and inactive-user sessions refused; stored created/expires epochs exact (UTC)');
  }, 120_000);

  it('notification relay: 24 h expiry boundary, leases, retries, exhaustion, dedup and terminal states (stub only)', async () => {
    const T = new Date('2026-12-25T12:00:00.000Z');
    const publisher = { publish: vi.fn(() => Promise.reject(new Error('publish must not be called'))) };
    const out = await inRollback(async (tx) => {
      const relay = new OutboxRelayService(joined(tx), publisher as unknown as SqsPublisher, configOf({ STOCK_EMAIL_ENABLED: true, NODE_ENV: 'test' }));
      const r = relay as unknown as {
        claim: (token: string) => Promise<{ id: string; alert_id: string; severity: string; attempts: number; activated_at: Date } | null>;
        review: (e: unknown, token: string) => Promise<{ kind: string; code?: string }>;
        fail: (e: unknown, token: string, code: string) => Promise<string>;
        finish: (id: string, token: string, outcome: Record<string, unknown>) => Promise<boolean>;
      };
      const [earliest] = await tx.$queryRaw<{ t: Date | null }[]>`SELECT min(available_at) AS t FROM notification_outbox WHERE status = 'PENDING'`;
      const first = new Date(Math.min(Date.parse('1960-01-01T00:00:00Z'), (earliest?.t?.getTime() ?? Infinity) - 86_400_000));
      const event = async (label: string, ageMs: number, leaseToken: string | null) => {
        const name = `${RUN} ${label}`;
        const ingredient = await tx.ingredient.create({
          data: { name, nameKey: name.toLowerCase(), unit: 'G', stockQuantity: '5', minimumStock: '10' },
          select: { id: true },
        });
        const alert = await tx.stockAlert.create({ data: { ingredientId: ingredient.id, openKey: ingredient.id, severity: 'LOW_STOCK' }, select: { id: true } });
        const activatedAt = new Date(T.getTime() - ageMs);
        const row = await tx.notificationOutbox.create({
          data: {
            alertId: alert.id, severity: 'LOW_STOCK', activatedAt, availableAt: first, attempts: 1,
            ...(leaseToken === null ? {} : { leaseToken, leaseUntil: new Date(T.getTime() + LEASE_MS) }),
          },
          select: { id: true },
        });
        return { id: row.id, alert_id: alert.id, severity: 'LOW_STOCK', attempts: 1, activated_at: activatedAt };
      };
      const tok = () => crypto.randomUUID();
      const tBefore = tok();
      const tAt = tok();
      const tAfter = tok();
      const eBefore = await event('before', EVENT_MAX_AGE_MS - 1, tBefore);
      const eAt = await event('at', EVENT_MAX_AGE_MS, tAt);
      const eAfter = await event('after', EVENT_MAX_AGE_MS + 1, tAfter);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(T);
      try {
        const expiry = {
          before: await r.review(eBefore, tBefore),
          at: await r.review(eAt, tAt),
          after: await r.review(eAfter, tAfter),
        };
        const statuses = await tx.notificationOutbox.findMany({ where: { id: { in: [eBefore.id, eAt.id, eAfter.id] } }, select: { id: true, status: true } });
        // Release the two live events so the scheduling checks below see only the dedicated event.
        await tx.notificationOutbox.updateMany({ where: { id: { in: [eBefore.id, eAt.id] } }, data: { status: 'SUPERSEDED', leaseToken: null, leaseUntil: null } });

        // Scheduling: claim, live lease, expired lease, retry backoff, exhaustion.
        const sched = await event('sched', HOUR, null);
        const a = tok();
        const claimed = await r.claim(a);
        const [lease] = await tx.$queryRaw<{ l: string; n: number }[]>`
          SELECT (extract(epoch FROM lease_until) * 1000)::bigint::text AS l, attempts AS n FROM notification_outbox WHERE id = ${sched.id}::uuid`;
        const whileLeased = await r.claim(tok());
        vi.setSystemTime(new Date(T.getTime() + LEASE_MS)); // lease_until = now: not yet expired (strict <)
        const atLeaseEnd = await r.claim(tok());
        vi.setSystemTime(new Date(T.getTime() + LEASE_MS + 1));
        const b = tok();
        const reclaimed = await r.claim(b);
        const staleOwner = await r.finish(sched.id, a, { status: 'PUBLISHED', publishedAt: new Date(), lastOutcomeCode: null });
        const deferred = await r.fail({ ...sched, attempts: 1 }, b, 'GATE_E_TEST');
        const [retry] = await tx.$queryRaw<{ a: string; s: string; lease: boolean }[]>`
          SELECT (extract(epoch FROM available_at) * 1000)::bigint::text AS a, status::text AS s, lease_token IS NULL AS lease
            FROM notification_outbox WHERE id = ${sched.id}::uuid`;
        const notDue = await r.claim(tok()); // available_at in the future
        await tx.$executeRaw`UPDATE notification_outbox SET available_at = ${first}::timestamptz WHERE id = ${sched.id}::uuid`;
        const c = tok();
        await r.claim(c);
        const exhausted = await r.fail({ ...sched, attempts: MAX_ATTEMPTS }, c, 'GATE_E_TEST');
        const [terminal] = await tx.$queryRaw<{ s: string }[]>`SELECT status::text AS s FROM notification_outbox WHERE id = ${sched.id}::uuid`;
        const afterTerminal = await r.claim(tok());
        const finishTerminal = await r.finish(sched.id, c, { status: 'PUBLISHED', publishedAt: new Date(), lastOutcomeCode: null });
        // Deduplication: one event per alert and severity (unique), checked inside a savepoint.
        await tx.$executeRaw`SAVEPOINT dedup`;
        let dedup = 'accepted';
        try {
          await tx.$executeRaw`
            INSERT INTO notification_outbox (id, alert_id, severity, activated_at, available_at)
            VALUES (${uuidV7()}::uuid, ${sched.alert_id}::uuid, 'LOW_STOCK', ${T}::timestamptz, ${T}::timestamptz)`;
        } catch (error: unknown) {
          dedup = JSON.stringify(error).includes('23505') || String(error).includes('unique') ? 'unique_violation' : String(error).slice(0, 80);
        }
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT dedup`;
        return {
          expiry, statuses, eAfterId: eAfter.id, claimedId: claimed?.id, schedId: sched.id, lease, whileLeased: whileLeased?.id,
          atLeaseEnd: atLeaseEnd?.id, reclaimed: reclaimed?.id, staleOwner, deferred, retry, notDue: notDue?.id, exhausted, terminal,
          afterTerminal: afterTerminal?.id, finishTerminal, dedup,
        };
      } finally {
        vi.useRealTimers();
      }
    });
    expect(out.expiry.before.kind).not.toBe('superseded');
    expect(out.expiry.at.kind).not.toBe('superseded'); // exactly 24 h: still deliverable (rule is age > 24 h)
    expect(out.expiry.after).toMatchObject({ kind: 'superseded', code: 'EXPIRED' });
    expect(out.statuses.find((s) => s.id === out.eAfterId)?.status).toBe('SUPERSEDED');
    expect(out.claimedId).toBe(out.schedId);
    expect(out.lease).toEqual({ l: String(T.getTime() + LEASE_MS), n: 2 });
    expect(out.whileLeased).not.toBe(out.schedId);
    expect(out.atLeaseEnd).not.toBe(out.schedId);
    expect(out.reclaimed).toBe(out.schedId);
    expect(out.staleOwner).toBe(false); // the first worker lost its lease: its outcome is not recorded
    expect(out.deferred).toBe('deferred');
    expect(out.retry?.s).toBe('PENDING');
    expect(out.retry?.lease).toBe(true);
    const delay = Number(out.retry?.a) - (T.getTime() + LEASE_MS + 1);
    expect(delay).toBeGreaterThanOrEqual(30_000);
    expect(delay).toBeLessThanOrEqual(60_000);
    expect(out.notDue).not.toBe(out.schedId);
    expect(out.exhausted).toBe('failed');
    expect(out.terminal?.s).toBe('FAILED');
    expect(out.afterTerminal).not.toBe(out.schedId);
    expect(out.finishTerminal).toBe(false);
    expect(out.dedup).toBe('unique_violation');
    expect(publisher.publish).not.toHaveBeenCalled();
    report(`RELAY expiry at fixed T: 24 h - 1 ms ${out.expiry.before.kind}, exactly 24 h ${out.expiry.at.kind}, 24 h + 1 ms`);
    report('  SUPERSEDED/EXPIRED; lease = T + 60 s exact, not re-claimed at lease end, re-claimed 1 ms later; stale worker');
    report(`  outcome refused; retry backoff ${String(delay / 1000)} s (30-60 s), not claimed before due; attempt 12 -> FAILED,`);
    report('  never re-claimed or finished; second event for the same alert/severity -> unique violation; publish never called');
  }, 120_000);

  it('correction safeguards detect credential and notification reactivation on real rows (rolled back)', async () => {
    const client = new pg.Client({ ...utcSessionConfig(isolatedUrl()), application_name: 'smtime-gate-e-safeguard' });
    await client.connect();
    try {
      await client.query('BEGIN');
      const tokenId = uuidV7();
      const sessionId = uuidV7();
      const ingredientId = uuidV7();
      const alertId = uuidV7();
      const eventId = uuidV7();
      await client.query(
        `INSERT INTO staff_setup_tokens (id, user_id, token_hash, created_at, expires_at)
         VALUES ($1, $2, $3, now() - interval '2 hours', now() - interval '1 minute')`,
        [tokenId, activeUserId, randomBytes(32).toString('hex')],
      );
      await client.query(
        `INSERT INTO staff_sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at)
         VALUES ($1, $2, $3, now() - interval '1500 minutes', now() - interval '1500 minutes', now() + interval '1 hour')`,
        [sessionId, activeUserId, randomBytes(32).toString('hex')],
      );
      const name = `${RUN} safeguard`;
      await client.query(
        `INSERT INTO ingredients (id, name, name_key, unit, stock_quantity, minimum_stock, updated_at)
         VALUES ($1, $2, $3, 'G', 5, 10, now())`,
        [ingredientId, name, name.toLowerCase()],
      );
      await client.query(`INSERT INTO stock_alerts (id, ingredient_id, open_key, severity) VALUES ($1, $2, $2, 'LOW_STOCK')`, [alertId, ingredientId]);
      await client.query(
        `INSERT INTO notification_outbox (id, alert_id, severity, activated_at, available_at)
         VALUES ($1, $2, 'LOW_STOCK', now() - interval '28 hours', now() - interval '28 hours' + interval '2 minutes')`,
        [eventId, alertId],
      );
      const credBefore = await usableCredentials(client);
      const eventsBefore = new Set(await eligibleEvents(client));
      // The same +5 h shift a correction applies.
      await client.query(`UPDATE staff_setup_tokens SET expires_at = expires_at + interval '5 hours' WHERE id = $1`, [tokenId]);
      await client.query(`UPDATE staff_sessions SET last_seen_at = last_seen_at + interval '5 hours' WHERE id = $1`, [sessionId]);
      await client.query(
        `UPDATE notification_outbox SET activated_at = activated_at + interval '5 hours', available_at = available_at + interval '5 hours' WHERE id = $1`,
        [eventId],
      );
      const reactivated = reactivatedCredentials(credBefore, await usableCredentials(client));
      const newlyEligible = (await eligibleEvents(client)).filter((id) => !eventsBefore.has(id));
      await client.query('ROLLBACK');
      expect(credBefore.some((c) => c.includes(tokenId) || c.includes(sessionId))).toBe(false);
      expect(reactivated.map((c) => c.split('@')[0])).toEqual([`session:${sessionId}`, `token:${tokenId}`].sort());
      expect(newlyEligible).toEqual([eventId]);
      report('SAFEGUARD live rows (rolled back): expired setup token, idle session (1,500 min > 1,440 max idle) and a 28 h');
      report('  event shifted +5 h -> reactivatedCredentials flags token and session, eligibility check flags the event');
    } finally {
      await client.end();
    }
  }, 60_000);

  it('corrected history: F08 movement times, order lifecycle and audit instants equal PostgreSQL epochs', async () => {
    const inventory = new InventoryService(prisma);
    const page = await inventory.history({ limit: '100' });
    const ids = page.movements.map((m) => m.id);
    const rows = await prisma.$queryRaw<{ id: string; us: string }[]>`
      SELECT id::text AS id, (extract(epoch FROM created_at) * 1000000)::bigint::text AS us FROM inventory_movements WHERE id = ANY(${ids}::uuid[])`;
    const epoch = new Map(rows.map((r) => [r.id, BigInt(r.us)]));
    const iso = (us: bigint) => `${new Date(Number(us / 1000n)).toISOString().slice(0, 19)}.${String(us % 1_000_000n).padStart(6, '0')}Z`;
    for (const m of page.movements) expect(m.createdAt).toBe(iso(epoch.get(m.id) ?? -1n));
    // Order lifecycle and actor ("who and when") instants read through Prisma equal the database epochs.
    const orders = await prisma.order.findMany({
      select: { id: true, createdAt: true, acceptedAt: true, inventoryDeductedAt: true, readyAt: true, servedAt: true, payment: { select: { paidAt: true } } },
    });
    const dbOrders = await prisma.$queryRaw<Record<string, string | null>[]>`
      SELECT o.id::text AS id, (extract(epoch FROM o.created_at) * 1000)::bigint::text AS c, (extract(epoch FROM o.accepted_at) * 1000)::bigint::text AS a,
             (extract(epoch FROM o.inventory_deducted_at) * 1000)::bigint::text AS d, (extract(epoch FROM o.ready_at) * 1000)::bigint::text AS r,
             (extract(epoch FROM o.served_at) * 1000)::bigint::text AS s, (extract(epoch FROM p.paid_at) * 1000)::bigint::text AS p
        FROM orders o LEFT JOIN payments p ON p.order_id = o.id`;
    const db = new Map(dbOrders.map((r) => [r.id, r]));
    const ms = (d: Date | null | undefined) => (d === null || d === undefined ? null : String(d.getTime()));
    let instants = 0;
    for (const o of orders) {
      const row = db.get(o.id);
      const pairs: [string | null, string | null | undefined][] = [
        [ms(o.createdAt), row?.c], [ms(o.acceptedAt), row?.a], [ms(o.inventoryDeductedAt), row?.d],
        [ms(o.readyAt), row?.r], [ms(o.servedAt), row?.s], [ms(o.payment?.paidAt), row?.p],
      ];
      for (const [prismaValue, dbValue] of pairs) {
        expect(prismaValue).toBe(dbValue ?? null);
        if (prismaValue !== null) instants += 1;
      }
    }
    // Historical corrected orders keep the lifecycle order the matrix guaranteed (no correction created a violation).
    const [lifecycle] = await prisma.$queryRaw<{ bad: number }[]>`
      SELECT count(*)::int AS bad FROM orders
       WHERE (ready_at IS NOT NULL AND accepted_at IS NOT NULL AND ready_at < accepted_at)
          OR (served_at IS NOT NULL AND ready_at IS NOT NULL AND served_at < ready_at)`;
    expect(lifecycle?.bad).toBe(0);
    report(`HISTORY F08 movement createdAt = PostgreSQL microsecond epochs for ${String(page.movements.length)} rows (no double offset);`);
    report(`  ${String(instants)} order/payment instants via Prisma = database epochs; ready>=accepted, served>=ready for all orders`);
  }, 60_000);
});
