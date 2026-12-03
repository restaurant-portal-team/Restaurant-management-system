/**
 * F06 live verification on the ISOLATED database restaurant_test (never restaurant_dev). Gate 3: run ONLY after
 * separate human approval (npm run test:db:isolated).
 *
 * The real TablesService and resolveOrderableTable run against real PostgreSQL through independent pooled
 * connections, so the advisory lock, FOR UPDATE / FOR SHARE row locks, lock_timeout and unique indexes are
 * exercised for real.
 *
 * Data safety:
 * - Refuses to run unless connected as restaurant_app to restaurant_test (connectIsolated).
 * - Uses ONLY table numbers 9000-9999 and refuses to run if any table in that range already exists.
 * - Refuses to run unless there is capacity to fill up to the 200-table limit inside that range.
 * - Creates throw-away orders only for its own tables; reads (never modifies) one existing user id for the
 *   order actor columns.
 * - Cleans up in afterAll by deleting ONLY the order and table ids it created (tracked in memory).
 */
import { randomBytes } from 'node:crypto';
import { ConflictException, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { AppConfig } from '../../src/config/env.validation.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { resolveOrderableTable } from '../../src/tables/orderable-table.js';
import { CREATE_LOCK, TablesService } from '../../src/tables/tables.service.js';
import { MAX_TABLES } from '../../src/tables/tables.types.js';
import { connectIsolated } from './isolated-db.ts';

const RANGE_START = 9000;
const RANGE_END = 9999;
const config = { get: () => 'http://localhost:5173' } as unknown as ConfigService<AppConfig, true>;
const tokenOf = (url: string): string => url.split('#table=')[1] ?? '';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('F06 tables (restaurant_app @ restaurant_test, committed throw-away rows)', () => {
  let prisma: PrismaClient;
  let tables: TablesService;
  let actorId: string;
  const owner: AuthenticatedStaff = {
    id: 'f06-isolated-test',
    fullName: 'F06',
    email: 'f06@example.test',
    role: 'OWNER',
    sessionId: 'n/a',
  };
  const createdTables: string[] = [];
  const createdOrders: string[] = [];
  let nextNumber = RANGE_START;

  const resolve = (token: unknown) => prisma.$transaction((tx) => resolveOrderableTable(tx, token));

  async function createTable(label: string | null = null) {
    const result = await tables.create({ number: nextNumber, label }, owner);
    nextNumber += 1;
    createdTables.push(result.table.id);
    return result;
  }

  async function addOrder(tableId: string, status: string, paymentStatus: 'UNPAID' | 'PAID'): Promise<void> {
    const at = new Date();
    const accepted = status === 'PREPARING' || status === 'READY' || status === 'SERVED';
    const ready = status === 'READY' || status === 'SERVED';
    const served = status === 'SERVED';
    const cancelled = status === 'CANCELLED';
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO orders (id, table_id, status, payment_status, tracking_token_hash, subtotal, updated_at,
                          accepted_at, accepted_by_id, inventory_deducted_at, ready_at, ready_by_id,
                          served_at, served_by_id, cancelled_at)
      VALUES (gen_random_uuid(), ${tableId}::uuid, ${status}::order_status, ${paymentStatus}::payment_status,
              ${randomBytes(32).toString('hex')}, 10, now(),
              ${accepted ? at : null}, ${accepted ? actorId : null}::uuid, ${accepted ? at : null},
              ${ready ? at : null}, ${ready ? actorId : null}::uuid,
              ${served ? at : null}, ${served ? actorId : null}::uuid, ${cancelled ? at : null})
      RETURNING id::text AS id`;
    if (rows[0]) createdOrders.push(rows[0].id);
  }

  beforeAll(async () => {
    prisma = await connectIsolated();
    tables = new TablesService(prisma as unknown as PrismaService, config);
    const inRange = await prisma.restaurantTable.count({ where: { number: { gte: RANGE_START, lte: RANGE_END } } });
    if (inRange > 0) throw new Error('Refusing to run: restaurant_test already has tables numbered 9000-9999.');
    const total = await prisma.restaurantTable.count();
    if (total > MAX_TABLES - 20) throw new Error('Refusing to run: not enough capacity below the 200-table limit.');
    const user = await prisma.user.findFirst({ select: { id: true }, orderBy: { createdAt: 'asc' } });
    if (!user) throw new Error('Refusing to run: restaurant_test has no user to reference as order actor.');
    actorId = user.id;
  }, 60_000);

  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterAll(async () => {
    if (createdOrders.length > 0) {
      await prisma.order.deleteMany({ where: { id: { in: createdOrders } } });
    }
    if (createdTables.length > 0) {
      await prisma.restaurantTable.deleteMany({
        where: { id: { in: createdTables }, number: { gte: RANGE_START, lte: RANGE_END } },
      });
    }
    const left = await prisma.restaurantTable.count({ where: { number: { gte: RANGE_START, lte: RANGE_END } } });
    await prisma.$disconnect();
    expect(left).toBe(0);
  }, 120_000);

  it('stores only the SHA-256 hash; the resolver needs a transaction client, a canonical token and an active table', async () => {
    const { table, orderingLink } = await createTable('Isolated');
    const token = tokenOf(orderingLink.url);
    const stored = await prisma.restaurantTable.findUnique({
      where: { id: table.id },
      select: { orderingTokenHash: true },
    });
    expect(stored?.orderingTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored?.orderingTokenHash).not.toContain(token);

    expect(await resolve(token)).toEqual({ id: table.id, number: table.number, label: 'Isolated' });
    await expect(resolveOrderableTable(prisma, token)).rejects.toThrow(/interactive transaction client/);
    expect(await resolve(`${token.slice(0, 42)}${token.at(-1) === 'A' ? 'B' : 'A'}`)).toBeNull();
    expect(await resolve('not-a-token')).toBeNull();

    await tables.update(table.id, { isActive: false }, owner);
    expect(await resolve(token)).toBeNull();
  });

  it('derives occupancy from every status/payment combination and multiple orders per table', async () => {
    const combos: [string, 'UNPAID' | 'PAID', boolean][] = [
      ['PENDING', 'UNPAID', true],
      ['PREPARING', 'UNPAID', true],
      ['READY', 'UNPAID', true],
      ['SERVED', 'UNPAID', true],
      ['SERVED', 'PAID', false],
      ['CANCELLED', 'UNPAID', false],
      ['CANCELLED', 'PAID', false],
    ];
    const expectations: [string, boolean][] = [];
    for (const [status, payment, blocking] of combos) {
      const { table } = await createTable(`${status}/${payment}`);
      await addOrder(table.id, status, payment);
      expectations.push([table.id, blocking]);
    }
    const multi = await createTable('multi');
    await addOrder(multi.table.id, 'SERVED', 'PAID');
    await addOrder(multi.table.id, 'READY', 'UNPAID');
    await addOrder(multi.table.id, 'SERVED', 'UNPAID');
    const inactive = await createTable('inactive occupied');
    await addOrder(inactive.table.id, 'PENDING', 'UNPAID');
    await tables.update(inactive.table.id, { isActive: false }, owner);

    const views = new Map((await tables.list()).map((v) => [v.id, v]));
    for (const [id, blocking] of expectations) {
      expect(views.get(id)?.occupancy, id).toBe(blocking ? 'OCCUPIED' : 'AVAILABLE');
    }
    expect(views.get(multi.table.id)).toMatchObject({ occupancy: 'OCCUPIED', openOrderCount: 2 });
    expect(views.get(inactive.table.id)).toMatchObject({ isActive: false, occupancy: 'OCCUPIED', openOrderCount: 1 });
  });

  it('concurrent creation of the same number: exactly one succeeds, the rest get 409', async () => {
    const number = nextNumber;
    nextNumber += 1;
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => tables.create({ number }, owner)));
    const ok = results.filter((r) => r.status === 'fulfilled');
    expect(ok).toHaveLength(1);
    for (const r of results) if (r.status === 'fulfilled') createdTables.push(r.value.table.id);
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictException)).toHaveLength(5);
  });

  it('advisory lock contention: a creator waiting longer than lock_timeout gets 503 and nothing is inserted', async () => {
    const before = await prisma.restaurantTable.count();
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CREATE_LOCK[0]}::int4, ${CREATE_LOCK[1]}::int4)`;
        await sleep(4_500);
      },
      { timeout: 15_000 },
    );
    await sleep(300);
    const number = nextNumber;
    nextNumber += 1;
    await expect(tables.create({ number }, owner)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await holder;
    expect(await prisma.restaurantTable.count()).toBe(before);
  }, 30_000);

  it('rotation: concurrent rotations -> exactly one wins; old and losing tokens never resolve; stale/replay -> 409', async () => {
    const { table, orderingLink } = await createTable('rotate');
    const original = tokenOf(orderingLink.url);
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        tables.rotateOrderingLink(table.id, { expectedIssuedAt: orderingLink.issuedAt }, owner),
      ),
    );
    const won = results.filter((r) => r.status === 'fulfilled');
    expect(won).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictException)).toHaveLength(3);
    const first = won[0];
    if (first?.status !== 'fulfilled') throw new Error('expected one successful rotation');
    const winner = first.value;
    expect(await resolve(tokenOf(winner.orderingLink.url))).toMatchObject({ id: table.id });
    expect(await resolve(original)).toBeNull();

    // Replay with the old expectedIssuedAt:
    await expect(
      tables.rotateOrderingLink(table.id, { expectedIssuedAt: orderingLink.issuedAt }, owner),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(await resolve(tokenOf(winner.orderingLink.url))).toMatchObject({ id: table.id });
  });

  it('rotation with microsecond-precision timestamps: ms comparison works and issuedAt strictly increases', async () => {
    const { table } = await createTable('precision');
    // Stored value with microseconds, one minute in the future (the clock has "not advanced").
    await prisma.$executeRaw`
      UPDATE restaurant_tables SET ordering_token_rotated_at = now() + interval '1 minute' + interval '0.000456 seconds'
       WHERE id = ${table.id}::uuid`;
    const seen = (await tables.list()).find((v) => v.id === table.id)?.orderingLinkIssuedAt ?? null;
    const result = await tables.rotateOrderingLink(table.id, { expectedIssuedAt: seen }, owner);
    expect(new Date(result.orderingLink.issuedAt).getTime()).toBe(new Date(seen ?? 0).getTime() + 1);
    await expect(tables.rotateOrderingLink(table.id, { expectedIssuedAt: seen }, owner)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('resolver FOR SHARE blocks deactivation and rotation until the order transaction ends', async () => {
    const { table, orderingLink } = await createTable('locked');
    const token = tokenOf(orderingLink.url);
    const events: string[] = [];
    const orderTx = prisma.$transaction(
      async (tx) => {
        expect(await resolveOrderableTable(tx, token)).toMatchObject({ id: table.id });
        events.push('resolved');
        await sleep(1_500);
        events.push('order-tx-end');
      },
      { timeout: 10_000 },
    );
    await sleep(300);
    const deactivate = tables.update(table.id, { isActive: false }, owner).then(() => events.push('deactivated'));
    await Promise.all([orderTx, deactivate]);
    expect(events).toEqual(['resolved', 'order-tx-end', 'deactivated']);
    expect(await resolve(token)).toBeNull();
  }, 30_000);

  it('the 200-table limit (inactive tables included) holds under concurrent creation', async () => {
    const total = await prisma.restaurantTable.count();
    const free = MAX_TABLES - total;
    const room = 3;
    for (let i = 0; i < free - room; i += 1) {
      const { table } = await createTable(null);
      if (i % 2 === 0) await tables.update(table.id, { isActive: false }, owner);
    }
    const start = nextNumber;
    nextNumber += 12;
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => tables.create({ number: start + i }, owner)),
    );
    for (const r of results) if (r.status === 'fulfilled') createdTables.push(r.value.table.id);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(room);
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictException)).toHaveLength(
      12 - room,
    );
    expect(await prisma.restaurantTable.count()).toBe(MAX_TABLES);
  }, 180_000);
});
