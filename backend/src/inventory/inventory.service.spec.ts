import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  createFakeInventoryDb,
  type FakeInventoryDb,
  prismaUniqueError,
  stockIngredient,
} from '../../test/support/fake-inventory-db.js';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { CreateAdjustmentDto } from './dto/inventory.dto.js';
import {
  ARCHIVED_MESSAGE,
  INSUFFICIENT_MESSAGE,
  InventoryService,
  KEY_REQUIRED_MESSAGE,
  KEY_REUSED_MESSAGE,
  LIMIT_MESSAGE,
  NO_CHANGE_MESSAGE,
  STALE_MESSAGE,
} from './inventory.service.js';
import { decodeCursor, encodeCursor } from './inventory.types.js';
import { parseIdempotencyKey, requestHash } from './request-hash.js';

const OWNER: AuthenticatedStaff = {
  id: 'owner-1',
  fullName: 'Owner One',
  email: 'o@example.com',
  role: 'OWNER',
  sessionId: 's',
};
const OWNER2: AuthenticatedStaff = { ...OWNER, id: 'owner-2', fullName: 'Owner Two' };
const ID = '0190a000-0000-7000-8000-0000000000c1';
const ID2 = '0190a000-0000-7000-8000-0000000000c2';
const K1 = '11111111-1111-4111-8111-111111111111';
const K2 = '22222222-2222-4222-8222-222222222222';

const svc = (db: FakeInventoryDb) => new InventoryService(db as unknown as PrismaService);
const stockIn = (over: Partial<CreateAdjustmentDto> = {}): CreateAdjustmentDto => ({
  ingredientId: ID,
  type: 'STOCK_IN',
  quantity: '250',
  expectedStock: '500',
  expectedStockVersion: '0',
  ...over,
});
let logged: string[];

beforeEach(() => {
  logged = [];
  const capture = (m: unknown) => {
    logged.push(String(m));
  };
  vi.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
});

function setup(over: Partial<ReturnType<typeof stockIngredient>> = {}) {
  return createFakeInventoryDb(
    [stockIngredient({ id: ID, ...over }), stockIngredient({ id: ID2, name: 'Sugar', stockQuantity: '0.000' })],
    [
      { id: 'owner-1', fullName: 'Owner One' },
      { id: 'owner-2', fullName: 'Owner Two' },
    ],
  );
}

describe('request hash and key parsing', () => {
  const base = {
    actorId: 'owner-1',
    ingredientId: ID,
    type: 'STOCK_IN' as const,
    quantity: '250.000',
    countedStock: null,
    expectedStock: '500.000',
    expectedStockVersion: '0',
    reason: null,
  };
  it('is deterministic, lowercase hex SHA-256 and sensitive to every field incl. the actor', () => {
    expect(requestHash(base)).toMatch(/^[0-9a-f]{64}$/);
    expect(requestHash(base)).toBe(requestHash({ ...base, ingredientId: ID.toUpperCase() }));
    for (const change of [
      { actorId: 'owner-2' },
      { quantity: '250.001' },
      { expectedStockVersion: '1' },
      { reason: 'x' },
      { type: 'WASTE' as const },
    ]) {
      expect(requestHash({ ...base, ...change })).not.toBe(requestHash(base));
    }
  });
  it('accepts only canonical UUID keys (lower-cased)', () => {
    expect(parseIdempotencyKey(K1.toUpperCase())).toBe(K1);
    for (const bad of [undefined, '', 'abc', `${K1}x`, 123, '11111111111141118111111111111111']) {
      expect(parseIdempotencyKey(bad)).toBeNull();
    }
  });
});

describe('InventoryService.adjust', () => {
  it('requires a UUID Idempotency-Key', async () => {
    await expect(svc(setup()).adjust(stockIn(), undefined, OWNER)).rejects.toThrow(
      new BadRequestException(KEY_REQUIRED_MESSAGE),
    );
    await expect(svc(setup()).adjust(stockIn(), 'not-a-uuid', OWNER)).rejects.toThrow(BadRequestException);
  });

  it('STOCK_IN: exact sum, version +1, one movement with key + hash, atomic', async () => {
    const db = setup({ stockQuantity: '0.100' });
    const result = await svc(db).adjust(stockIn({ quantity: '0.2', expectedStock: '0.1' }), K1, OWNER, 'r1');
    expect(result.replayed).toBe(false);
    expect(result.movement).toMatchObject({
      type: 'STOCK_IN',
      quantityDelta: '0.200',
      balanceAfter: '0.300',
      actor: { id: 'owner-1', fullName: 'Owner One' },
    });
    expect(result.ingredient).toMatchObject({ stockQuantity: '0.300', stockVersion: '1' });
    expect(db.movements).toHaveLength(1);
    expect(db.movements[0]).toMatchObject({ idempotencyKey: K1, requestHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(db.sql.slice(0, 2)).toEqual([
      "SET LOCAL lock_timeout = '3s'",
      'SELECT unit::text AS unit, stock_quantity::text AS stock, stock_version::text AS version, is_archived FROM ingredients WHERE id = $?::uuid FOR UPDATE',
    ]);
    expect(logged).toEqual([`inventory_adjusted type=STOCK_IN ingredient=${ID} actor=owner-1 [r1]`]);
    expect(logged.join()).not.toMatch(/0\.2|11111111/);
  });

  it('WASTE: subtracts, requires a reason, rejects more than the stock (never negative)', async () => {
    const db = setup();
    await expect(svc(db).adjust(stockIn({ type: 'WASTE', quantity: '10' }), K1, OWNER)).rejects.toThrow(
      /reason is required/,
    );
    await expect(
      svc(db).adjust(stockIn({ type: 'WASTE', quantity: '500.001', reason: 'spilled' }), K1, OWNER),
    ).rejects.toThrow(new ConflictException(INSUFFICIENT_MESSAGE));
    const r = await svc(db).adjust(
      stockIn({ type: 'WASTE', quantity: '500', reason: '  spoiled   batch ' }),
      K2,
      OWNER,
    );
    expect(r.movement).toMatchObject({ quantityDelta: '-500.000', balanceAfter: '0.000', reason: 'spoiled batch' });
    expect(r.ingredient.stockStatus).toBe('OUT_OF_STOCK');
  });

  it('ADJUSTMENT: counted stock, server delta (both signs), reason required, zero delta rejected', async () => {
    const db = setup();
    await expect(
      svc(db).adjust(stockIn({ type: 'ADJUSTMENT', quantity: undefined, countedStock: '480' }), K1, OWNER),
    ).rejects.toThrow(/reason is required/);
    await expect(
      svc(db).adjust(
        stockIn({ type: 'ADJUSTMENT', quantity: undefined, countedStock: '500', reason: 'recount' }),
        K1,
        OWNER,
      ),
    ).rejects.toThrow(new BadRequestException(NO_CHANGE_MESSAGE));
    const down = await svc(db).adjust(
      stockIn({ type: 'ADJUSTMENT', quantity: undefined, countedStock: '480', reason: 'recount' }),
      K1,
      OWNER,
    );
    expect(down.movement).toMatchObject({ type: 'ADJUSTMENT', quantityDelta: '-20.000', balanceAfter: '480.000' });
    const up = await svc(db).adjust(
      {
        ingredientId: ID,
        type: 'ADJUSTMENT',
        countedStock: '600',
        expectedStock: '480',
        expectedStockVersion: '1',
        reason: 'found box',
      },
      K2,
      OWNER,
    );
    expect(up.movement.quantityDelta).toBe('120.000');
  });

  it.each([
    ['countedStock on STOCK_IN', stockIn({ countedStock: '5' }), /countedStock is not allowed/],
    [
      'quantity on ADJUSTMENT',
      stockIn({ type: 'ADJUSTMENT', countedStock: '5', reason: 'r' }),
      /quantity is not allowed/,
    ],
    ['missing quantity', stockIn({ quantity: undefined }), /quantity is required/],
    ['zero quantity', stockIn({ quantity: '0' }), /greater than zero/],
    ['4 decimals', stockIn({ quantity: '1.0001' }), /3 decimal/],
    ['negative', stockIn({ quantity: '-1' }), /decimal string/],
    ['blank reason', stockIn({ type: 'WASTE', reason: '   ' }), /reason must be/],
    ['huge version', stockIn({ expectedStockVersion: '9223372036854775808' }), /out of range/],
  ])('rejects %s with 400 before touching the database', async (_label, dto, message) => {
    const db = setup();
    await expect(svc(db).adjust(dto, K1, OWNER)).rejects.toThrow(message);
    expect(db.sql).toEqual([]);
  });

  it('PCS: whole numbers only (checked against the locked unit)', async () => {
    const db = setup({ unit: 'PCS', stockQuantity: '12.000' });
    await expect(svc(db).adjust(stockIn({ quantity: '1.5', expectedStock: '12' }), K1, OWNER)).rejects.toThrow(
      /whole numbers for PCS/,
    );
    expect(
      (await svc(db).adjust(stockIn({ quantity: '3', expectedStock: '12' }), K2, OWNER)).ingredient.stockQuantity,
    ).toBe('15.000');
  });

  it('rejects a result above 10,000,000', async () => {
    const db = setup({ stockQuantity: '9999999.000' });
    await expect(svc(db).adjust(stockIn({ quantity: '1.001', expectedStock: '9999999' }), K1, OWNER)).rejects.toThrow(
      new ConflictException(LIMIT_MESSAGE),
    );
  });

  it('archived ingredients: every operation 409, nothing changes', async () => {
    const db = setup({ isArchived: true });
    await expect(svc(db).adjust(stockIn(), K1, OWNER)).rejects.toThrow(new ConflictException(ARCHIVED_MESSAGE));
    expect(db.ingredients[0]).toMatchObject({ stockQuantity: '500.000', stockVersion: 0n });
  });

  it('stale stock or version -> 409; ABA (same stock, newer version) is detected', async () => {
    const db = setup();
    await expect(svc(db).adjust(stockIn({ expectedStock: '499' }), K1, OWNER)).rejects.toThrow(
      new ConflictException(STALE_MESSAGE),
    );
    // B: +100 then -100 -> stock back to 500, version 2.
    await svc(db).adjust(stockIn({ quantity: '100' }), K2, OWNER2);
    await svc(db).adjust(
      {
        ingredientId: ID,
        type: 'WASTE',
        quantity: '100',
        reason: 'test',
        expectedStock: '600',
        expectedStockVersion: '1',
      },
      '33333333-3333-4333-8333-333333333333',
      OWNER2,
    );
    expect(db.ingredients[0]).toMatchObject({ stockQuantity: '500.000', stockVersion: 2n });
    // A's stale correction (saw 500 at version 0):
    await expect(
      svc(db).adjust(
        stockIn({ type: 'ADJUSTMENT', quantity: undefined, countedStock: '480', reason: 'recount' }),
        K1,
        OWNER,
      ),
    ).rejects.toThrow(new ConflictException(STALE_MESSAGE));
    expect(db.movements).toHaveLength(2);
  });

  it('lost-response replay: same key + same request returns the stored movement, no new movement or version change', async () => {
    const db = setup();
    const first = await svc(db).adjust(stockIn(), K1, OWNER);
    const replay = await svc(db).adjust(stockIn(), K1, OWNER);
    expect(replay.replayed).toBe(true);
    expect(replay.movement).toEqual(first.movement);
    expect(db.movements).toHaveLength(1);
    expect(db.ingredients[0]?.stockVersion).toBe(1n);
    expect(logged.at(-1)).toMatch(/^inventory_adjustment_replayed/);
  });

  it('replay after later movements: original balanceAfter vs current stock are distinct; no stale rejection', async () => {
    const db = setup();
    await svc(db).adjust(stockIn(), K1, OWNER);
    await svc(db).adjust(stockIn({ quantity: '50', expectedStock: '750', expectedStockVersion: '1' }), K2, OWNER);
    const replay = await svc(db).adjust(stockIn(), K1, OWNER);
    expect(replay.replayed).toBe(true);
    expect(replay.movement.balanceAfter).toBe('750.000');
    expect(replay.ingredient.stockQuantity).toBe('800.000');
    expect(db.movements).toHaveLength(2);
  });

  it('replay is checked before archive and stale checks', async () => {
    const db = setup();
    await svc(db).adjust(stockIn(), K1, OWNER);
    const row = db.ingredients[0];
    if (row) row.isArchived = true;
    expect((await svc(db).adjust(stockIn(), K1, OWNER)).replayed).toBe(true);
  });

  it('same key + different payload, other actor or other ingredient -> 409 without details', async () => {
    const db = setup();
    await svc(db).adjust(stockIn(), K1, OWNER);
    for (const [dto, who] of [
      [stockIn({ quantity: '251' }), OWNER],
      [stockIn(), OWNER2],
      [stockIn({ ingredientId: ID2, expectedStock: '0' }), OWNER],
    ] as const) {
      const error = await svc(db)
        .adjust(dto, K1, who)
        .catch((e: unknown) => e);
      expect(error).toEqual(new ConflictException(KEY_REUSED_MESSAGE));
    }
    expect(db.movements).toHaveLength(1);
  });

  it('concurrent requests with the same key: exactly one mutation, the others replay', async () => {
    const db = setup();
    const results = await Promise.all(Array.from({ length: 5 }, () => svc(db).adjust(stockIn(), K1, OWNER)));
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(db.movements).toHaveLength(1);
    expect(db.ingredients[0]).toMatchObject({ stockQuantity: '750.000', stockVersion: 1n });
  });

  it.each([
    ['same hash -> replay', true],
    ['different hash -> 409', false],
  ])(
    'unique-index race (%s): the follow-up lookup runs after rollback in a fresh statement',
    async (_label, sameHash) => {
      const db = setup();
      const hash = requestHash({
        actorId: 'owner-1',
        ingredientId: ID,
        type: 'STOCK_IN',
        quantity: '250.000',
        countedStock: null,
        expectedStock: '500.000',
        expectedStockVersion: '0',
        reason: null,
      });
      // A concurrent transaction commits a movement with the same key after our in-transaction lookup but before our
      // insert: the insert then fails on the unique index, our transaction rolls back, and the key is looked up again.
      db.failNext('movementCreate', prismaUniqueError('inventory_movements_idempotency_key_key'));
      let lookups = 0;
      db.hooks.lookup = () => {
        lookups += 1;
        if (lookups === 2) {
          db.movements.push({
            id: '0190a000-0000-7000-8000-0000000000d1',
            ingredientId: ID,
            type: 'STOCK_IN',
            quantityDelta: '250.000',
            balanceAfter: '750.000',
            reason: null,
            orderId: null,
            actorId: 'owner-1',
            idempotencyKey: K1,
            requestHash: sameHash ? hash : 'f'.repeat(64),
            createdAt: '2026-12-13T09:59:59.000000Z',
          });
        }
      };
      const outcome = await svc(db)
        .adjust(stockIn(), K1, OWNER)
        .catch((e: unknown) => e);
      if (sameHash)
        expect(outcome).toMatchObject({ replayed: true, movement: { id: '0190a000-0000-7000-8000-0000000000d1' } });
      else expect(outcome).toEqual(new ConflictException(KEY_REUSED_MESSAGE));
      expect(db.movements).toHaveLength(1);
      // Our own rolled-back attempt changed nothing.
      expect(db.ingredients[0]).toMatchObject({ stockQuantity: '500.000', stockVersion: 0n });
    },
  );

  it('only the idempotency unique index is treated as an idempotency conflict', async () => {
    const db = setup();
    db.failNext('movementCreate', prismaUniqueError('inventory_movements_order_id_ingredient_id_type_key'));
    await expect(svc(db).adjust(stockIn(), K1, OWNER)).rejects.toThrow('Unique constraint failed');
  });

  it('rolls back stock and version when the movement insert fails; lock timeout -> 503', async () => {
    const db = setup();
    db.failNext('movementCreate', new Error('connection lost'));
    await expect(svc(db).adjust(stockIn(), K1, OWNER)).rejects.toThrow('connection lost');
    expect(db.ingredients[0]).toMatchObject({ stockQuantity: '500.000', stockVersion: 0n });
    db.failNext(
      'rowLock',
      Object.assign(new Error('x'), {
        code: 'P2010',
        meta: { driverAdapterError: { cause: { originalCode: '55P03' } } },
      }),
    );
    await expect(svc(db).adjust(stockIn(), K1, OWNER)).rejects.toThrow(ServiceUnavailableException);
    expect(db.movements).toHaveLength(0);
  });

  it('unknown ingredient -> 404', async () => {
    await expect(
      svc(setup()).adjust(stockIn({ ingredientId: '0190a000-0000-7000-8000-0000000000ff' }), K1, OWNER),
    ).rejects.toThrow(NotFoundException);
  });
});

describe('InventoryService.history (keyset pagination)', () => {
  async function seeded() {
    const db = setup();
    for (let i = 0; i < 5; i += 1) {
      await svc(db).adjust(
        stockIn({ quantity: '1', expectedStock: String(500 + i), expectedStockVersion: String(i) }),
        `0000000${String(i)}-0000-4000-8000-000000000000`,
        OWNER,
      );
    }
    return db;
  }

  it('returns newest first with a cursor; pages never duplicate or skip under stable data', async () => {
    const db = await seeded();
    const s = svc(db);
    const page1 = await s.history({ limit: '2' });
    const page2 = await s.history({ limit: '2', cursor: page1.nextCursor ?? '' });
    const page3 = await s.history({ limit: '2', cursor: page2.nextCursor ?? '' });
    const ids = [...page1.movements, ...page2.movements, ...page3.movements].map((m) => m.id);
    expect(new Set(ids).size).toBe(5);
    expect(page3.nextCursor).toBeNull();
    expect(page1.movements[0]?.balanceAfter).toBe('505.000');
  });

  it('rows inserted between requests do not shift later pages', async () => {
    const db = await seeded();
    const s = svc(db);
    const page1 = await s.history({ limit: '2' });
    await s.adjust(stockIn({ quantity: '1', expectedStock: '505', expectedStockVersion: '5' }), K2, OWNER);
    const page2 = await s.history({ limit: '10', cursor: page1.nextCursor ?? '' });
    expect(page2.movements).toHaveLength(3);
    expect(page2.movements.map((m) => m.id)).not.toContain(db.movements.at(-1)?.id);
  });

  it('filters by ingredient and type, includes the stock summary, validates limit and cursor strictly', async () => {
    const db = await seeded();
    const s = svc(db);
    const filtered = await s.history({ ingredientId: ID, type: 'STOCK_IN' });
    expect(filtered.ingredient).toMatchObject({ id: ID, stockQuantity: '505.000', stockVersion: '5' });
    expect((await s.history({ type: 'WASTE' })).movements).toHaveLength(0);
    for (const limit of ['0', '101', '999']) await expect(s.history({ limit })).rejects.toThrow(/limit/);
    for (const cursor of ['abc', encodeCursor('2026-12-13T09:00:00.000Z', ID), 'x'.repeat(10)]) {
      await expect(s.history({ cursor })).rejects.toThrow(/cursor is invalid/);
    }
    await expect(s.history({ ingredientId: '0190a000-0000-7000-8000-0000000000ff' })).rejects.toThrow(
      NotFoundException,
    );
  });

  it('cursor round trip', () => {
    const c = encodeCursor('2026-12-13T09:00:00.123456Z', ID);
    expect(decodeCursor(c)).toEqual({ createdAt: '2026-12-13T09:00:00.123456Z', id: ID });
  });
});
