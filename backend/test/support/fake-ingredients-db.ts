/**
 * In-memory stand-in for the Prisma calls used by IngredientsService (F07): exactly the query shapes it uses,
 * serialized interactive transactions with rollback (snapshot/restore), recorded raw SQL and injectable errors.
 * Quantities are stored as canonical "N.ddd" strings (what PostgreSQL DECIMAL(12,3) returns as text).
 * Real PostgreSQL behaviour (unique index, CHECKs, FOR UPDATE, advisory lock, concurrency) is verified separately in
 * test/db-isolated/f07-ingredients.db-spec.ts.
 */
import { randomUUID } from 'node:crypto';
import { createFakeAlertTables } from './fake-stock-alerts-db.js';

export interface FakeIngredient {
  id: string;
  name: string;
  nameKey: string;
  unit: 'G' | 'ML' | 'PCS';
  stockQuantity: string;
  minimumStock: string;
  isArchived: boolean;
  stockVersion: bigint;
  createdAt: Date;
  updatedAt: Date;
}

export interface FakeMovement {
  id: string;
  ingredientId: string;
  type: string;
  quantityDelta: string;
  balanceAfter: string;
  actorId: string;
}

type Op = 'lock' | 'count' | 'create' | 'movement' | 'update' | 'rowLock';

export function prismaUniqueError(index: string): Error {
  return Object.assign(new Error('Unique constraint failed'), {
    code: 'P2002',
    meta: { driverAdapterError: { cause: { kind: 'UniqueConstraintViolation', constraint: { index } } } },
  });
}

function settle<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error: unknown) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

export function fakeIngredient(overrides: Partial<FakeIngredient> = {}): FakeIngredient {
  const created = new Date('2026-12-07T09:00:00Z');
  const name = overrides.name ?? 'Cheese';
  return {
    id: randomUUID(),
    name,
    nameKey: name.toLowerCase(),
    unit: 'G',
    stockQuantity: '0.000',
    minimumStock: '0.000',
    isArchived: false,
    stockVersion: 0n,
    createdAt: created,
    updatedAt: created,
    ...overrides,
  };
}

export function createFakeIngredientsDb(
  initial: FakeIngredient[] = [],
  refs: { movements?: FakeMovement[]; recipes?: string[]; requirements?: string[] } = {},
) {
  const ingredients = initial.map((i) => ({ ...i }));
  const movements: FakeMovement[] = (refs.movements ?? []).map((m) => ({ ...m }));
  const recipes = [...(refs.recipes ?? [])];
  const requirements = [...(refs.requirements ?? [])];
  const alertTables = createFakeAlertTables(() => ingredients);
  const sql: string[] = [];
  const transactions: unknown[] = [];
  const failures = new Map<Op, Error[]>();

  const step = (op: Op): void => {
    const error = failures.get(op)?.shift();
    if (error) throw error;
  };

  const view = (row: FakeIngredient, select?: Record<string, unknown>): Record<string, unknown> => {
    const counts = {
      inventoryMovements: movements.filter((m) => m.ingredientId === row.id).length,
      recipeIngredients: recipes.filter((id) => id === row.id).length,
      orderRequirements: requirements.filter((id) => id === row.id).length,
    };
    const full: Record<string, unknown> = { ...row, _count: counts };
    if (!select) return full;
    return Object.fromEntries(Object.keys(select).map((key) => [key, full[key]]));
  };

  const find = (id: string): FakeIngredient => {
    const row = ingredients.find((i) => i.id === id);
    if (!row) throw Object.assign(new Error('No record found'), { code: 'P2025' });
    return row;
  };

  const assertUniqueName = (nameKey: string, ignoreId?: string): void => {
    if (ingredients.some((i) => i.id !== ignoreId && i.nameKey === nameKey)) {
      throw prismaUniqueError('ingredients_name_key_key');
    }
  };

  const ingredient = {
    findMany: ({ where, select }: { where?: Record<string, unknown>; select?: Record<string, unknown> } = {}) =>
      settle(() =>
        ingredients
          .filter((i) => where === undefined || alertTables.findStockStates(where).some((s) => s.id === i.id))
          .sort((a, b) => (a.nameKey < b.nameKey ? -1 : a.nameKey > b.nameKey ? 1 : 0))
          .map((row) => view(row, select)),
      ),
    findUniqueOrThrow: ({ where, select }: { where: { id: string }; select?: Record<string, unknown> }) =>
      settle(() => view(find(where.id), select)),
    count: () =>
      settle(() => {
        step('count');
        return ingredients.length;
      }),
    create: ({ data, select }: { data: Partial<FakeIngredient>; select?: Record<string, unknown> }) =>
      settle(() => {
        step('create');
        const row = fakeIngredient({ ...data, id: randomUUID(), createdAt: new Date(), updatedAt: new Date() });
        assertUniqueName(row.nameKey);
        ingredients.push(row);
        return view(row, select);
      }),
    update: ({
      where,
      data,
      select,
    }: {
      where: { id: string };
      data: Partial<FakeIngredient>;
      select?: Record<string, unknown>;
    }) =>
      settle(() => {
        step('update');
        const row = find(where.id);
        if (data.nameKey !== undefined) assertUniqueName(data.nameKey, row.id);
        const { stockVersion, ...rest } = data as Omit<Partial<FakeIngredient>, 'stockVersion'> & {
          stockVersion?: unknown;
        };
        Object.assign(row, rest, { updatedAt: new Date() });
        if (typeof stockVersion === 'object' && stockVersion !== null && 'increment' in stockVersion) {
          row.stockVersion += BigInt((stockVersion as { increment: number }).increment);
        } else if (typeof stockVersion === 'bigint') {
          row.stockVersion = stockVersion;
        }
        return view(row, select);
      }),
  };

  const inventoryMovement = {
    create: ({ data }: { data: Omit<FakeMovement, 'id'> }) =>
      settle(() => {
        step('movement');
        const row = { ...data, id: randomUUID() };
        movements.push(row);
        return { id: row.id };
      }),
    count: ({ where }: { where: { ingredientId: string } }) =>
      settle(() => movements.filter((m) => m.ingredientId === where.ingredientId).length),
  };
  const recipeIngredient = {
    count: ({ where }: { where: { ingredientId: string } }) =>
      settle(() => recipes.filter((id) => id === where.ingredientId).length),
  };
  const orderIngredientRequirement = {
    count: ({ where }: { where: { ingredientId: string } }) =>
      settle(() => requirements.filter((id) => id === where.ingredientId).length),
  };

  const text = (strings: TemplateStringsArray) => strings.join('$?').replace(/\s+/g, ' ').trim();

  const $executeRaw = (strings: TemplateStringsArray) =>
    settle(() => {
      const statement = text(strings);
      sql.push(statement);
      if (statement.includes('pg_advisory_xact_lock')) step('lock');
      return 1;
    });

  const $queryRaw = (strings: TemplateStringsArray, ...values: unknown[]) =>
    settle((): unknown[] => {
      const statement = text(strings);
      sql.push(statement);
      if (!statement.includes('FOR UPDATE')) return [];
      step('rowLock');
      const row = ingredients.find((i) => i.id === values[0]);
      return row
        ? [{ unit: row.unit, stock: row.stockQuantity, minimum: row.minimumStock, is_archived: row.isArchived }]
        : [];
    });

  const snapshot = () => ({
    ingredients: ingredients.map((i) => ({ ...i })),
    movements: movements.map((m) => ({ ...m })),
    alerts: alertTables.snapshot(),
  });
  const restore = (state: ReturnType<typeof snapshot>) => {
    ingredients.splice(0, ingredients.length, ...state.ingredients);
    movements.splice(0, movements.length, ...state.movements);
    alertTables.restore(state.alerts);
  };

  const txClient = {
    ingredient,
    inventoryMovement,
    recipeIngredient,
    orderIngredientRequirement,
    ...alertTables.models,
    $executeRaw,
    $queryRaw,
  };
  let queue: Promise<unknown> = Promise.resolve();

  return {
    ingredients,
    movements,
    recipes,
    requirements,
    alertTables,
    sql,
    transactions,
    failNext(op: Op, error: Error) {
      failures.set(op, [...(failures.get(op) ?? []), error]);
    },
    txClient,
    ...txClient,
    $disconnect: () => Promise.resolve(),
    $transaction(fn: (tx: typeof txClient) => Promise<unknown>, options?: unknown): Promise<unknown> {
      transactions.push(options);
      const run = async () => {
        const state = snapshot();
        try {
          return await fn(txClient);
        } catch (error) {
          restore(state);
          throw error;
        }
      };
      const result = queue.then(run, run);
      queue = result.catch(() => undefined);
      return result;
    },
  };
}

export type FakeIngredientsDb = ReturnType<typeof createFakeIngredientsDb>;
