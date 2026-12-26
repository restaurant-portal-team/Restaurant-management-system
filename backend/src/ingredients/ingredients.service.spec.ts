import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  createFakeIngredientsDb,
  type FakeIngredientsDb,
  fakeIngredient,
  prismaUniqueError,
} from '../../test/support/fake-ingredients-db.js';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  ARCHIVE_BLOCKED_MESSAGE,
  BUSY_MESSAGE,
  CREATE_LOCK,
  DUPLICATE_NAME_MESSAGE,
  EMPTY_UPDATE_MESSAGE,
  INGREDIENT_LIMIT_MESSAGE,
  IngredientsService,
  normalizeIngredientName,
  UNIT_LOCKED_MESSAGE,
} from './ingredients.service.js';
import { MAX_INGREDIENTS, toIngredientView } from './ingredients.types.js';

const OWNER: AuthenticatedStaff = {
  id: 'owner-1',
  fullName: 'Owner',
  email: 'o@example.com',
  role: 'OWNER',
  sessionId: 's',
};
const service = (db: FakeIngredientsDb) => new IngredientsService(db as unknown as PrismaService);
let logged: string[];

beforeEach(() => {
  logged = [];
  const capture = (m: unknown) => {
    logged.push(String(m));
  };
  vi.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
});

describe('ingredient names (NFC + F02 normalisation)', () => {
  it('normalises whitespace and builds the name key', () => {
    expect(normalizeIngredientName('  Mozzarella   Cheese ')).toEqual({
      name: 'Mozzarella Cheese',
      nameKey: 'mozzarella cheese',
    });
  });

  it('makes composed and decomposed spellings identical (NFC)', () => {
    const composed = normalizeIngredientName('Café crème');
    const decomposed = normalizeIngredientName('Café crème');
    expect(decomposed).toEqual(composed);
  });

  it('keeps Urdu names and rejects blank, control characters and > 100 characters', () => {
    expect(normalizeIngredientName('  ہلدی  ').name).toBe('ہلدی');
    expect(() => normalizeIngredientName('   ')).toThrow(BadRequestException);
    expect(() => normalizeIngredientName('a\tb')).toThrow(BadRequestException);
    expect(() => normalizeIngredientName('x'.repeat(101))).toThrow(BadRequestException);
  });
});

describe('IngredientsService.list / view', () => {
  it('returns canonical decimals, derived status and unitLocked, never internal keys', async () => {
    const a = fakeIngredient({ name: 'Flour', nameKey: 'flour', stockQuantity: '50.000', minimumStock: '100.000' });
    const b = fakeIngredient({
      name: 'Eggs',
      nameKey: 'eggs',
      unit: 'PCS',
      stockQuantity: '0.000',
      minimumStock: '12.000',
    });
    const views = await service(createFakeIngredientsDb([a, b])).list();
    expect(views.map((v) => [v.name, v.stockStatus, v.unitLocked])).toEqual([
      ['Eggs', 'OUT_OF_STOCK', false],
      ['Flour', 'LOW_STOCK', true],
    ]);
    expect(Object.keys(views[0] ?? {}).sort()).toEqual(
      [
        'createdAt',
        'id',
        'isArchived',
        'minimumStock',
        'name',
        'stockQuantity',
        'stockStatus',
        'unit',
        'unitLocked',
        'updatedAt',
      ].sort(),
    );
  });

  it('marks the unit locked by any movement, recipe or order reference even at zero stock', () => {
    const row = { ...fakeIngredient(), _count: { inventoryMovements: 0, recipeIngredients: 0, orderRequirements: 0 } };
    expect(toIngredientView(row).unitLocked).toBe(false);
    expect(toIngredientView({ ...row, _count: { ...row._count, inventoryMovements: 1 } }).unitLocked).toBe(true);
    expect(toIngredientView({ ...row, _count: { ...row._count, recipeIngredients: 1 } }).unitLocked).toBe(true);
    expect(toIngredientView({ ...row, _count: { ...row._count, orderRequirements: 1 } }).unitLocked).toBe(true);
  });
});

describe('IngredientsService.create', () => {
  it('creates the ingredient and its INITIAL_STOCK movement in one locked transaction', async () => {
    const db = createFakeIngredientsDb();
    const view = await service(db).create(
      { name: ' Cheese ', unit: 'G', initialStock: '1500', minimumStock: '200.5' },
      OWNER,
      'r1',
    );
    expect(view).toMatchObject({
      name: 'Cheese',
      unit: 'G',
      stockQuantity: '1500.000',
      minimumStock: '200.500',
      stockStatus: 'HEALTHY',
    });
    expect(view.unitLocked).toBe(true);
    expect(db.movements).toEqual([
      expect.objectContaining({
        type: 'INITIAL_STOCK',
        quantityDelta: '1500.000',
        balanceAfter: '1500.000',
        actorId: 'owner-1',
      }),
    ]);
    expect(db.sql).toEqual(["SET LOCAL lock_timeout = '3s'", 'SELECT pg_advisory_xact_lock($?::int4, $?::int4)']);
    expect(CREATE_LOCK).toEqual([20261203, 7]);
    expect(db.transactions).toEqual([{ isolationLevel: 'ReadCommitted', maxWait: 5000, timeout: 10000 }]);
    expect(logged).toEqual([`ingredient_created actor=owner-1 target=${view.id} unit=G initial_stock=yes [r1]`]);
    expect(logged.join()).not.toMatch(/Cheese|1500/);
  });

  it('creates no movement for zero or omitted initial stock', async () => {
    const db = createFakeIngredientsDb();
    const view = await service(db).create({ name: 'Salt', unit: 'G', minimumStock: '0' }, OWNER);
    expect(view).toMatchObject({ stockQuantity: '0.000', stockStatus: 'OUT_OF_STOCK', unitLocked: false });
    expect(db.movements).toHaveLength(0);
  });

  it('rolls back the ingredient when the movement insert fails (atomic)', async () => {
    const db = createFakeIngredientsDb();
    db.failNext('movement', new Error('connection lost'));
    await expect(
      service(db).create({ name: 'Rice', unit: 'G', initialStock: '5', minimumStock: '1' }, OWNER),
    ).rejects.toThrow('connection lost');
    expect(db.ingredients).toHaveLength(0);
    expect(db.movements).toHaveLength(0);
  });

  it.each([
    ['PCS fraction', { unit: 'PCS', initialStock: '1.5', minimumStock: '1' }, /whole number for PCS/],
    ['negative', { unit: 'G', initialStock: '-1', minimumStock: '0' }, /decimal string/],
    ['over limit', { unit: 'G', initialStock: '10000001', minimumStock: '0' }, /at most 10,000,000/],
    ['4 decimals', { unit: 'ML', initialStock: '1', minimumStock: '0.0001' }, /3 decimal/],
  ] as const)('rejects %s with 400 before touching the database', async (_label, input, message) => {
    const db = createFakeIngredientsDb();
    await expect(service(db).create({ name: 'X', ...input }, OWNER)).rejects.toThrow(message);
    expect(db.transactions).toHaveLength(0);
  });

  it('rejects duplicate names after normalisation (case, spaces, NFC) with 409', async () => {
    const db = createFakeIngredientsDb();
    await service(db).create({ name: 'Café Crème', unit: 'G', minimumStock: '0' }, OWNER);
    for (const name of ['café crème', '  CAFÉ   CRÈME ', 'Café Crème']) {
      await expect(service(db).create({ name, unit: 'G', minimumStock: '0' }, OWNER)).rejects.toThrow(
        new ConflictException(DUPLICATE_NAME_MESSAGE),
      );
    }
    expect(db.ingredients).toHaveLength(1);
  });

  it('enforces the 1000-ingredient limit including archived ones', async () => {
    const all = Array.from({ length: MAX_INGREDIENTS }, (_, i) =>
      fakeIngredient({ name: `I${String(i)}`, nameKey: `i${String(i)}`, isArchived: i % 2 === 0 }),
    );
    const db = createFakeIngredientsDb(all);
    await expect(service(db).create({ name: 'New', unit: 'G', minimumStock: '0' }, OWNER)).rejects.toThrow(
      new ConflictException(INGREDIENT_LIMIT_MESSAGE),
    );
  });

  it('maps lock timeouts to 503', async () => {
    const db = createFakeIngredientsDb();
    db.failNext(
      'lock',
      Object.assign(new Error('x'), {
        code: 'P2010',
        meta: { driverAdapterError: { cause: { originalCode: '55P03' } } },
      }),
    );
    await expect(service(db).create({ name: 'A', unit: 'G', minimumStock: '0' }, OWNER)).rejects.toThrow(
      new ServiceUnavailableException(BUSY_MESSAGE),
    );
  });

  it('never maps an unrelated unique violation to the name message', async () => {
    const db = createFakeIngredientsDb();
    db.failNext('create', prismaUniqueError('ingredients_pkey'));
    await expect(service(db).create({ name: 'A', unit: 'G', minimumStock: '0' }, OWNER)).rejects.toThrow(
      'Unexpected unique constraint violation',
    );
  });
});

describe('F08 stock-version protocol in F07 edits', () => {
  it('starts new ingredients at version 0 (also with initial stock)', async () => {
    const db = createFakeIngredientsDb();
    await service(db).create({ name: 'Rice', unit: 'G', initialStock: '10', minimumStock: '1' }, OWNER);
    expect(db.ingredients[0]?.stockVersion).toBe(0n);
  });

  it.each([
    ['minimum stock change', { minimumStock: '7' }],
    ['unit change', { unit: 'ML' as const }],
    ['archive', { isArchived: true }],
  ])('increments exactly once on an actual %s', async (_label, changes) => {
    const i = fakeIngredient({ name: 'Oil', nameKey: 'oil', minimumStock: '2.000' });
    const db = createFakeIngredientsDb([i]);
    await service(db).update(i.id, changes, OWNER);
    expect(db.ingredients[0]?.stockVersion).toBe(1n);
  });

  it('does not increment for name-only changes, identical values or failed updates', async () => {
    const i = fakeIngredient({ name: 'Oil', nameKey: 'oil', minimumStock: '2.000', stockQuantity: '5.000' });
    const db = createFakeIngredientsDb([i]);
    await service(db).update(i.id, { name: 'Olive Oil' }, OWNER);
    await service(db).update(i.id, { minimumStock: '2', unit: 'G', isArchived: false }, OWNER);
    await expect(service(db).update(i.id, { unit: 'ML' }, OWNER)).rejects.toThrow(ConflictException);
    db.failNext('update', new Error('connection lost'));
    await expect(service(db).update(i.id, { minimumStock: '9' }, OWNER)).rejects.toThrow('connection lost');
    expect(db.ingredients[0]?.stockVersion).toBe(0n);
    expect(db.ingredients[0]?.minimumStock).toBe('2.000');
  });

  it('keeps the F07 API contract unchanged (no stockVersion in the view)', async () => {
    const db = createFakeIngredientsDb([fakeIngredient({ name: 'Oil', nameKey: 'oil' })]);
    expect((await service(db).list())[0]).not.toHaveProperty('stockVersion');
  });
});

describe('IngredientsService.update', () => {
  it('rejects an empty update and unknown ids', async () => {
    const svc = service(createFakeIngredientsDb());
    await expect(svc.update('x', {}, OWNER)).rejects.toThrow(new BadRequestException(EMPTY_UPDATE_MESSAGE));
    await expect(svc.update('00000000-0000-7000-8000-000000000000', { minimumStock: '1' }, OWNER)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('locks the row FOR UPDATE first and updates name and minimum, auditing field names only', async () => {
    const i = fakeIngredient({ name: 'Flour', nameKey: 'flour', stockQuantity: '50.000', minimumStock: '10.000' });
    const db = createFakeIngredientsDb([i]);
    const view = await service(db).update(i.id, { name: 'Wheat Flour', minimumStock: '60' }, OWNER, 'r');
    expect(view).toMatchObject({
      name: 'Wheat Flour',
      minimumStock: '60.000',
      stockStatus: 'LOW_STOCK',
      stockQuantity: '50.000',
    });
    expect(db.sql[1]).toMatch(/FROM ingredients WHERE id = \$\?::uuid FOR UPDATE$/);
    expect(logged).toEqual([`ingredient_updated actor=owner-1 target=${i.id} fields=minimumStock,name [r]`]);
  });

  it('treats an unchanged unit/name/minimum as no change (no write, no audit)', async () => {
    const i = fakeIngredient({ name: 'Flour', nameKey: 'flour', stockQuantity: '50.000', minimumStock: '10.000' });
    const db = createFakeIngredientsDb([i], {
      movements: [
        {
          id: 'm',
          ingredientId: i.id,
          type: 'INITIAL_STOCK',
          quantityDelta: '50.000',
          balanceAfter: '50.000',
          actorId: 'o',
        },
      ],
    });
    await service(db).update(i.id, { unit: 'G', name: ' Flour ', minimumStock: '10' }, OWNER);
    expect(logged).toEqual([]);
  });

  it('allows a unit change only with zero stock and no movement, recipe or order reference', async () => {
    const i = fakeIngredient({ name: 'Oil', nameKey: 'oil', unit: 'G', minimumStock: '2.000' });
    const db = createFakeIngredientsDb([i]);
    expect((await service(db).update(i.id, { unit: 'ML' }, OWNER)).unit).toBe('ML');

    const cases: [string, Parameters<typeof createFakeIngredientsDb>[1], Partial<typeof i>][] = [
      ['stock > 0', {}, { stockQuantity: '1.000' }],
      [
        'INITIAL_STOCK movement',
        {
          movements: [
            {
              id: 'm',
              ingredientId: i.id,
              type: 'INITIAL_STOCK',
              quantityDelta: '1.000',
              balanceAfter: '1.000',
              actorId: 'o',
            },
          ],
        },
        {},
      ],
      ['recipe reference', { recipes: [i.id] }, {}],
      ['order requirement', { requirements: [i.id] }, {}],
    ];
    for (const [label, refs, overrides] of cases) {
      const locked = createFakeIngredientsDb([{ ...i, unit: 'G', ...overrides }], refs);
      await expect(service(locked).update(i.id, { unit: 'ML' }, OWNER), label).rejects.toThrow(
        new ConflictException(UNIT_LOCKED_MESSAGE),
      );
      expect(locked.ingredients[0]?.unit, label).toBe('G');
    }
  });

  it('validates minimumStock against the NEW unit and keeps a stored fractional minimum invalid for PCS', async () => {
    const i = fakeIngredient({ name: 'Eggs', nameKey: 'eggs', unit: 'G', minimumStock: '2.500' });
    await expect(service(createFakeIngredientsDb([i])).update(i.id, { unit: 'PCS' }, OWNER)).rejects.toThrow(
      /whole number for PCS/,
    );
    await expect(
      service(createFakeIngredientsDb([i])).update(i.id, { unit: 'PCS', minimumStock: '1.5' }, OWNER),
    ).rejects.toThrow(/whole number for PCS/);
    expect(
      (await service(createFakeIngredientsDb([i])).update(i.id, { unit: 'PCS', minimumStock: '3' }, OWNER)).unit,
    ).toBe('PCS');
  });

  it('archives (blocked while in a recipe) and unarchives with separate audit actions; history untouched', async () => {
    const i = fakeIngredient({ name: 'Basil', nameKey: 'basil', stockQuantity: '5.000' });
    const movement = {
      id: 'm',
      ingredientId: i.id,
      type: 'INITIAL_STOCK',
      quantityDelta: '5.000',
      balanceAfter: '5.000',
      actorId: 'o',
    };
    const blocked = createFakeIngredientsDb([i], { recipes: [i.id], movements: [movement] });
    await expect(service(blocked).update(i.id, { isArchived: true }, OWNER)).rejects.toThrow(
      new ConflictException(ARCHIVE_BLOCKED_MESSAGE),
    );

    const db = createFakeIngredientsDb([i], { movements: [movement] });
    expect((await service(db).update(i.id, { isArchived: true }, OWNER)).isArchived).toBe(true);
    expect((await service(db).update(i.id, { isArchived: false }, OWNER)).isArchived).toBe(false);
    expect(logged.map((l) => l.split(' ')[0])).toEqual(['ingredient_archived', 'ingredient_unarchived']);
    expect(db.movements).toEqual([movement]);
    expect(db.ingredients[0]?.stockQuantity).toBe('5.000');
  });

  it('maps a rename to an existing name to 409', async () => {
    const a = fakeIngredient({ name: 'Salt', nameKey: 'salt' });
    const b = fakeIngredient({ name: 'Sugar', nameKey: 'sugar' });
    await expect(service(createFakeIngredientsDb([a, b])).update(b.id, { name: 'SALT' }, OWNER)).rejects.toThrow(
      new ConflictException(DUPLICATE_NAME_MESSAGE),
    );
  });
});
