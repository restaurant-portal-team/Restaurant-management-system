import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import {
  createFakeTablesDb,
  type FakeOrder,
  type FakeTablesDb,
  fakeTable,
  prismaDbError,
  prismaUniqueError,
} from '../../test/support/fake-tables-db.js';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import type { AppConfig } from '../config/env.validation.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { resolveOrderableTable } from './orderable-table.js';
import { hashOrderingToken } from './ordering-token.js';
import {
  BUSY_MESSAGE,
  CREATE_LOCK,
  DUPLICATE_NUMBER_MESSAGE,
  EMPTY_UPDATE_MESSAGE,
  normalizeLabel,
  STALE_LINK_MESSAGE,
  TABLE_LIMIT_MESSAGE,
  TablesService,
  violatedUnique,
} from './tables.service.js';
import { MAX_TABLES, toTableView, toWaiterView } from './tables.types.js';

const ORIGIN = 'https://restonex.example.com';
const OWNER: AuthenticatedStaff = {
  id: 'owner-1',
  fullName: 'Owner',
  email: 'owner@example.com',
  role: 'OWNER',
  sessionId: 's1',
};

function service(db: FakeTablesDb, origin = ORIGIN): TablesService {
  const config = { get: () => origin } as unknown as ConfigService<AppConfig, true>;
  return new TablesService(db as unknown as PrismaService, config);
}

const tokenOf = (url: string): string => url.split('#table=')[1] ?? '';
let logged: string[];

beforeEach(() => {
  logged = [];
  const capture = (message: unknown) => {
    logged.push(String(message));
  };
  vi.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'error').mockImplementation(capture);
});

describe('TablesService construction and helpers', () => {
  it('requires PUBLIC_WEB_ORIGIN', () => {
    expect(() => service(createFakeTablesDb(), '')).toThrow(/PUBLIC_WEB_ORIGIN/);
  });

  it('normalises labels (trim, collapse spaces) and rejects blank or control characters', () => {
    expect(normalizeLabel('  Window   seat ')).toBe('Window seat');
    expect(normalizeLabel(null)).toBeNull();
    expect(normalizeLabel(undefined)).toBeUndefined();
    expect(() => normalizeLabel('   ')).toThrow(BadRequestException);
    expect(() => normalizeLabel('a\tb')).toThrow(BadRequestException);
    expect(() => normalizeLabel('x'.repeat(61))).toThrow(BadRequestException);
    expect(normalizeLabel('ب'.repeat(60))).toHaveLength(60);
  });

  it('distinguishes duplicate numbers from token-hash collisions by constraint name only', () => {
    expect(violatedUnique(prismaUniqueError('restaurant_tables_number_key'))).toBe('number');
    expect(violatedUnique(prismaUniqueError('restaurant_tables_ordering_token_hash_key'))).toBe('token');
    expect(violatedUnique(prismaUniqueError('restaurant_tables_pkey'))).toBe('other');
    expect(violatedUnique(new Error('x'))).toBeNull();
  });

  it('views never contain the token hash; waiters get a minimal view', () => {
    const view = toTableView(fakeTable({ orderingTokenHash: 'f'.repeat(64), orderingTokenRotatedAt: new Date() }), 2);
    expect(JSON.stringify(view)).not.toContain('f'.repeat(64));
    expect(Object.keys(view).sort()).toEqual(
      [
        'createdAt',
        'id',
        'isActive',
        'label',
        'number',
        'occupancy',
        'openOrderCount',
        'orderingLinkIssuedAt',
        'updatedAt',
      ].sort(),
    );
    expect(Object.keys(toWaiterView(view)).sort()).toEqual(
      ['id', 'isActive', 'label', 'number', 'occupancy', 'openOrderCount'].sort(),
    );
  });
});

describe('TablesService.list (derived occupancy)', () => {
  const STATUSES: FakeOrder['status'][] = ['PENDING', 'PREPARING', 'READY', 'SERVED', 'CANCELLED'];
  const PAYMENTS: FakeOrder['paymentStatus'][] = ['UNPAID', 'PAID'];

  it.each(STATUSES.flatMap((status) => PAYMENTS.map((paymentStatus) => [status, paymentStatus] as const)))(
    'one %s/%s order',
    async (status, paymentStatus) => {
      const table = fakeTable({ number: 1 });
      const db = createFakeTablesDb([table], [{ id: 'o1', tableId: table.id, status, paymentStatus }]);
      const [view] = await service(db).list();
      const blocking =
        ['PENDING', 'PREPARING', 'READY'].includes(status) || (status === 'SERVED' && paymentStatus === 'UNPAID');
      expect(view?.occupancy).toBe(blocking ? 'OCCUPIED' : 'AVAILABLE');
      expect(view?.openOrderCount).toBe(blocking ? 1 : 0);
    },
  );

  it('counts multiple orders per table, keeps activation independent, orders by number, one snapshot', async () => {
    const a = fakeTable({ number: 7 });
    const b = fakeTable({ number: 2, isActive: false });
    const c = fakeTable({ number: 5 });
    const orders: FakeOrder[] = [
      { id: '1', tableId: a.id, status: 'SERVED', paymentStatus: 'PAID' },
      { id: '2', tableId: a.id, status: 'CANCELLED', paymentStatus: 'UNPAID' },
      { id: '3', tableId: b.id, status: 'READY', paymentStatus: 'UNPAID' },
      { id: '4', tableId: b.id, status: 'SERVED', paymentStatus: 'UNPAID' },
      { id: '5', tableId: b.id, status: 'SERVED', paymentStatus: 'PAID' },
    ];
    const db = createFakeTablesDb([a, b, c], orders);
    const views = await service(db).list();
    expect(views.map((v) => [v.number, v.isActive, v.occupancy, v.openOrderCount])).toEqual([
      [2, false, 'OCCUPIED', 2],
      [5, true, 'AVAILABLE', 0],
      [7, true, 'AVAILABLE', 0],
    ]);
    expect(db.transactions).toEqual([{ kind: 'batch', options: { isolationLevel: 'RepeatableRead' } }]);
  });
});

describe('TablesService.create', () => {
  it('creates a table with a one-time link; stores only the hash; audit log has no token, hash or URL', async () => {
    const db = createFakeTablesDb();
    const result = await service(db).create({ number: 12, label: '  Window  ' }, OWNER, 'req-1');
    const token = tokenOf(result.orderingLink.url);
    expect(result.orderingLink.url).toBe(`${ORIGIN}/menu#table=${token}`);
    expect(result.table).toMatchObject({
      number: 12,
      label: 'Window',
      isActive: true,
      occupancy: 'AVAILABLE',
      openOrderCount: 0,
    });
    expect(result.table.orderingLinkIssuedAt).toBe(result.orderingLink.issuedAt);
    expect(db.tables[0]?.orderingTokenHash).toBe(hashOrderingToken(token));
    expect(JSON.stringify(result)).not.toContain(hashOrderingToken(token));
    const logs = logged.join('\n');
    expect(logs).toContain('table_created actor=owner-1');
    expect(logs).toContain('number=12');
    expect(logs).not.toContain(token);
    expect(logs).not.toContain(hashOrderingToken(token));
    expect(logs).not.toContain('/menu');
  });

  it('runs lock_timeout, the advisory lock, count and insert in ONE READ COMMITTED interactive transaction', async () => {
    const db = createFakeTablesDb();
    await service(db).create({ number: 1 }, OWNER);
    expect(db.transactions).toEqual([
      { kind: 'interactive', options: { isolationLevel: 'ReadCommitted', maxWait: 5000, timeout: 10000 } },
    ]);
    expect(db.sql).toEqual(["SET LOCAL lock_timeout = '3s'", 'SELECT pg_advisory_xact_lock($?::int4, $?::int4)']);
    expect(CREATE_LOCK).toEqual([20261202, 6]);
  });

  it('enforces the 200-table limit including inactive tables, without inserting', async () => {
    const existing = Array.from({ length: MAX_TABLES }, (_, i) => fakeTable({ number: i + 1, isActive: i % 2 === 0 }));
    const db = createFakeTablesDb(existing);
    await expect(service(db).create({ number: 9999 }, OWNER)).rejects.toThrow(
      new ConflictException(TABLE_LIMIT_MESSAGE),
    );
    expect(db.tables).toHaveLength(MAX_TABLES);
  });

  it('allows the 200th table', async () => {
    const db = createFakeTablesDb(Array.from({ length: MAX_TABLES - 1 }, (_, i) => fakeTable({ number: i + 1 })));
    await service(db).create({ number: 9999 }, OWNER);
    expect(db.tables).toHaveLength(MAX_TABLES);
  });

  it('maps a duplicate number to 409 and does not retry', async () => {
    const db = createFakeTablesDb([fakeTable({ number: 4 })]);
    await expect(service(db).create({ number: 4 }, OWNER)).rejects.toThrow(
      new ConflictException(DUPLICATE_NUMBER_MESSAGE),
    );
    expect(db.transactions).toHaveLength(1);
  });

  it('retries a token-hash collision ONCE in a fresh transaction, then succeeds', async () => {
    const db = createFakeTablesDb();
    db.failNext('create', prismaUniqueError('restaurant_tables_ordering_token_hash_key'));
    const result = await service(db).create({ number: 3 }, OWNER);
    expect(db.transactions).toHaveLength(2);
    expect(db.tables).toHaveLength(1);
    expect(db.tables[0]?.orderingTokenHash).toBe(hashOrderingToken(tokenOf(result.orderingLink.url)));
    expect(logged).toContain('ordering_token_collision_retry');
  });

  it('gives up after a second collision with a generic error (no constraint details)', async () => {
    const db = createFakeTablesDb();
    db.failNext('create', prismaUniqueError('restaurant_tables_ordering_token_hash_key'));
    db.failNext('create', prismaUniqueError('restaurant_tables_ordering_token_hash_key'));
    await expect(service(db).create({ number: 3 }, OWNER)).rejects.toThrow('Unexpected unique constraint violation');
    expect(db.transactions).toHaveLength(2);
    expect(db.tables).toHaveLength(0);
  });

  it.each([
    ['lock timeout 55P03', prismaDbError('P2010', '55P03')],
    ['transaction timeout P2028', Object.assign(new Error('timeout'), { code: 'P2028' })],
    ['deadlock P2034', prismaDbError('P2034', '40P01')],
  ])('maps %s to 503 and rolls back', async (_label, error) => {
    const db = createFakeTablesDb();
    db.failNext('lock', error);
    await expect(service(db).create({ number: 3 }, OWNER)).rejects.toThrow(
      new ServiceUnavailableException(BUSY_MESSAGE),
    );
    expect(db.tables).toHaveLength(0);
  });

  it('rolls back when the insert fails after the lock and count', async () => {
    const db = createFakeTablesDb();
    db.failNext('create', new Error('connection lost'));
    await expect(service(db).create({ number: 3 }, OWNER)).rejects.toThrow('connection lost');
    expect(db.tables).toHaveLength(0);
  });
});

describe('TablesService.update', () => {
  it('rejects an empty update', async () => {
    const t = fakeTable({ number: 1 });
    await expect(service(createFakeTablesDb([t])).update(t.id, {}, OWNER)).rejects.toThrow(
      new BadRequestException(EMPTY_UPDATE_MESSAGE),
    );
  });

  it('returns 404 for an unknown table', async () => {
    await expect(service(createFakeTablesDb()).update('missing', { isActive: false }, OWNER)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('updates number and label, audits only changed fields, never touches the token', async () => {
    const t = fakeTable({ number: 1, label: 'A', orderingTokenHash: 'a'.repeat(64) });
    const db = createFakeTablesDb([t]);
    const view = await service(db).update(t.id, { number: 2, label: '  Patio ', isActive: true }, OWNER, 'r');
    expect(view).toMatchObject({ number: 2, label: 'Patio', isActive: true });
    expect(db.tables[0]?.orderingTokenHash).toBe('a'.repeat(64));
    expect(logged).toEqual([`table_updated actor=owner-1 target=${t.id} fields=number,label [r]`]);
  });

  it('deactivates an occupied table (existing orders untouched) and reactivates it, with separate audit actions', async () => {
    const t = fakeTable({ number: 1 });
    const db = createFakeTablesDb([t], [{ id: 'o', tableId: t.id, status: 'PREPARING', paymentStatus: 'UNPAID' }]);
    const off = await service(db).update(t.id, { isActive: false }, OWNER);
    expect(off).toMatchObject({ isActive: false, occupancy: 'OCCUPIED', openOrderCount: 1 });
    expect(db.orders[0]?.status).toBe('PREPARING');
    const on = await service(db).update(t.id, { isActive: true }, OWNER);
    expect(on.isActive).toBe(true);
    expect(logged.map((l) => l.split(' ')[0])).toEqual(['table_deactivated', 'table_activated']);
  });

  it('clears the label with null and is a no-op (no write, no audit) when nothing changes', async () => {
    const t = fakeTable({ number: 1, label: 'A' });
    const db = createFakeTablesDb([t]);
    expect((await service(db).update(t.id, { label: null }, OWNER)).label).toBeNull();
    logged.length = 0;
    await service(db).update(t.id, { number: 1, isActive: true }, OWNER);
    expect(logged).toEqual([]);
  });

  it('maps a duplicate number to 409', async () => {
    const a = fakeTable({ number: 1 });
    const db = createFakeTablesDb([a, fakeTable({ number: 2 })]);
    await expect(service(db).update(a.id, { number: 2 }, OWNER)).rejects.toThrow(
      new ConflictException(DUPLICATE_NUMBER_MESSAGE),
    );
  });
});

describe('TablesService.rotateOrderingLink', () => {
  const issued = new Date('2026-12-02T10:00:00.123Z');

  function setup() {
    const t = fakeTable({ number: 5, orderingTokenHash: 'b'.repeat(64), orderingTokenRotatedAt: issued });
    return { t, db: createFakeTablesDb([t]) };
  }

  it('rotates when expectedIssuedAt matches: new hash, strictly newer issuedAt, link only after commit', async () => {
    const { t, db } = setup();
    const result = await service(db).rotateOrderingLink(t.id, { expectedIssuedAt: issued.toISOString() }, OWNER, 'r');
    const token = tokenOf(result.orderingLink.url);
    expect(db.tables[0]?.orderingTokenHash).toBe(hashOrderingToken(token));
    expect(new Date(result.orderingLink.issuedAt).getTime()).toBeGreaterThan(issued.getTime());
    expect(result.table.orderingLinkIssuedAt).toBe(result.orderingLink.issuedAt);
    expect(db.sql).toEqual([
      "SET LOCAL lock_timeout = '3s'",
      'SELECT ordering_token_hash AS hash, ordering_token_rotated_at AS issued_at FROM restaurant_tables WHERE id = $?::uuid FOR UPDATE',
    ]);
    expect(logged).toEqual([`table_link_rotated actor=owner-1 target=${t.id} [r]`]);
  });

  it('issues previous + 1 ms when the clock has not advanced (identical-timestamp protection)', async () => {
    const future = new Date(Date.now() + 60_000);
    const t = fakeTable({ number: 5, orderingTokenHash: 'b'.repeat(64), orderingTokenRotatedAt: future });
    const db = createFakeTablesDb([t]);
    const result = await service(db).rotateOrderingLink(t.id, { expectedIssuedAt: future.toISOString() }, OWNER);
    expect(new Date(result.orderingLink.issuedAt).getTime()).toBe(future.getTime() + 1);
  });

  it('rejects stale and replayed requests with 409 and leaves the current token valid', async () => {
    const { t, db } = setup();
    const first = await service(db).rotateOrderingLink(t.id, { expectedIssuedAt: issued.toISOString() }, OWNER);
    const current = db.tables[0]?.orderingTokenHash;
    // Replay of the same request (old expectedIssuedAt):
    await expect(
      service(db).rotateOrderingLink(t.id, { expectedIssuedAt: issued.toISOString() }, OWNER),
    ).rejects.toThrow(new ConflictException(STALE_LINK_MESSAGE));
    await expect(service(db).rotateOrderingLink(t.id, { expectedIssuedAt: null }, OWNER)).rejects.toThrow(
      ConflictException,
    );
    expect(db.tables[0]?.orderingTokenHash).toBe(current);
    expect(current).toBe(hashOrderingToken(tokenOf(first.orderingLink.url)));
  });

  it('two rotations from the same observed state: exactly one wins, the loser returns no link', async () => {
    const { t, db } = setup();
    const svc = service(db);
    const results = await Promise.allSettled([
      svc.rotateOrderingLink(t.id, { expectedIssuedAt: issued.toISOString() }, OWNER),
      svc.rotateOrderingLink(t.id, { expectedIssuedAt: issued.toISOString() }, OWNER),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled');
    expect(won).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const winner = (won[0] as PromiseFulfilledResult<{ orderingLink: { url: string } }>).value;
    expect(db.tables[0]?.orderingTokenHash).toBe(hashOrderingToken(tokenOf(winner.orderingLink.url)));
  });

  it('guards the UPDATE with the previously observed hash (count 0 -> 409, rolled back)', async () => {
    const { t, db } = setup();
    db.hooks.rowLock = () => {
      // Simulate a concurrent writer changing the hash between the row read and the guarded update.
      const row = db.tables[0];
      if (row) row.orderingTokenHash = 'c'.repeat(64);
    };
    await expect(
      service(db).rotateOrderingLink(t.id, { expectedIssuedAt: issued.toISOString() }, OWNER),
    ).rejects.toThrow(new ConflictException(STALE_LINK_MESSAGE));
  });

  it('supports the first link for a table that never had one (expectedIssuedAt null)', async () => {
    const t = fakeTable({ number: 8 });
    const db = createFakeTablesDb([t]);
    const result = await service(db).rotateOrderingLink(t.id, { expectedIssuedAt: null }, OWNER);
    expect(result.orderingLink.url).toContain('/menu#table=');
  });

  it('returns 404 for an unknown table', async () => {
    await expect(
      service(createFakeTablesDb()).rotateOrderingLink(
        '00000000-0000-7000-8000-000000000000',
        { expectedIssuedAt: null },
        OWNER,
      ),
    ).rejects.toThrow(NotFoundException);
  });

  it('retries a token-hash collision once in a fresh transaction (stale protection still applies)', async () => {
    const { t, db } = setup();
    db.failNext('updateMany', prismaUniqueError('restaurant_tables_ordering_token_hash_key'));
    const result = await service(db).rotateOrderingLink(t.id, { expectedIssuedAt: issued.toISOString() }, OWNER);
    expect(db.transactions).toHaveLength(2);
    expect(db.tables[0]?.orderingTokenHash).toBe(hashOrderingToken(tokenOf(result.orderingLink.url)));
  });

  it('maps a row-lock timeout to 503 and keeps the old token', async () => {
    const { t, db } = setup();
    db.failNext('rowLock', prismaDbError('P2010', '55P03'));
    await expect(
      service(db).rotateOrderingLink(t.id, { expectedIssuedAt: issued.toISOString() }, OWNER),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(db.tables[0]?.orderingTokenHash).toBe('b'.repeat(64));
  });
});

describe('resolveOrderableTable (internal, F11)', () => {
  it('refuses the global client (must be a transaction client)', async () => {
    const db = createFakeTablesDb();
    await expect(resolveOrderableTable(db as never, 'x')).rejects.toThrow(/interactive transaction client/);
  });

  it('returns null for non-canonical tokens without querying', async () => {
    const db = createFakeTablesDb();
    for (const bad of ['', 'A'.repeat(42), `${'A'.repeat(42)}B`, null, 7]) {
      expect(await resolveOrderableTable(db.txClient as never, bad)).toBeNull();
    }
    expect(db.sql).toEqual([]);
  });

  it('resolves only an active table whose CURRENT token matches, using FOR SHARE', async () => {
    const db = createFakeTablesDb();
    const created = await service(db).create({ number: 9 }, OWNER);
    const token = tokenOf(created.orderingLink.url);
    expect(await resolveOrderableTable(db.txClient as never, token)).toEqual({
      id: created.table.id,
      number: 9,
      label: null,
    });
    expect(db.sql.at(-1)).toMatch(/FOR SHARE$/);

    // Old token after rotation -> null.
    await service(db).rotateOrderingLink(created.table.id, { expectedIssuedAt: created.orderingLink.issuedAt }, OWNER);
    expect(await resolveOrderableTable(db.txClient as never, token)).toBeNull();

    // Inactive table -> null even with its current token.
    const t2 = await service(db).create({ number: 10 }, OWNER);
    await service(db).update(t2.table.id, { isActive: false }, OWNER);
    expect(await resolveOrderableTable(db.txClient as never, tokenOf(t2.orderingLink.url))).toBeNull();
  });
});
