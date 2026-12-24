/**
 * In-memory stand-in for the Prisma calls used by InventoryService (F08): ingredient row lock, idempotency lookup,
 * stock + stock_version update, movement insert (with the unique idempotency index), and the keyset history query.
 * Interactive transactions run one at a time (a conservative stand-in for FOR UPDATE) with rollback on error.
 * Real PostgreSQL behaviour (locks, unique index, CHECKs, concurrency) is verified in
 * test/db-isolated/f08-inventory.db-spec.ts (needs separate approval).
 */
import { randomUUID } from 'node:crypto';
import { createFakeAlertTables } from './fake-stock-alerts-db.js';

export interface FakeStockIngredient {
  id: string;
  name: string;
  unit: 'G' | 'ML' | 'PCS';
  stockQuantity: string;
  minimumStock: string;
  isArchived: boolean;
  stockVersion: bigint;
}

export interface FakeMovement {
  id: string;
  ingredientId: string;
  type: string;
  quantityDelta: string;
  balanceAfter: string;
  reason: string | null;
  orderId: string | null;
  actorId: string;
  idempotencyKey: string | null;
  requestHash: string | null;
  /** ISO UTC with microseconds (as PostgreSQL returns via to_char). */
  createdAt: string;
}

type Op = 'rowLock' | 'update' | 'movementCreate' | 'lookup';

function settle<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error: unknown) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

export function prismaUniqueError(index: string): Error {
  return Object.assign(new Error('Unique constraint failed'), {
    code: 'P2002',
    meta: { driverAdapterError: { cause: { kind: 'UniqueConstraintViolation', constraint: { index } } } },
  });
}

export function stockIngredient(overrides: Partial<FakeStockIngredient> = {}): FakeStockIngredient {
  return {
    id: randomUUID(),
    name: 'Flour',
    unit: 'G',
    stockQuantity: '500.000',
    minimumStock: '100.000',
    isArchived: false,
    stockVersion: 0n,
    ...overrides,
  };
}

let tick = 0;
/** Strictly increasing microsecond timestamps (so ordering ties are tested via ids explicitly when needed). */
export function nextTimestamp(): string {
  tick += 1;
  const base = Date.UTC(2026, 11, 13, 9, 0, 0);
  const micros = BigInt(base) * 1000n + BigInt(tick) * 1000n;
  const ms = Number(micros / 1000n);
  const iso = new Date(ms).toISOString().replace('Z', '');
  return `${iso}${(micros % 1000n).toString().padStart(3, '0')}Z`;
}

export function createFakeInventoryDb(
  initial: FakeStockIngredient[] = [],
  users: { id: string; fullName: string }[] = [{ id: 'owner-1', fullName: 'Owner One' }],
  initialMovements: FakeMovement[] = [],
) {
  const ingredients = initial.map((i) => ({ ...i }));
  const movements = initialMovements.map((m) => ({ ...m }));
  const alertTables = createFakeAlertTables(() => ingredients);
  const sql: string[] = [];
  const failures = new Map<Op, Error[]>();
  const hooks: Partial<Record<Op, () => void>> = {};
  const step = (op: Op) => {
    hooks[op]?.();
    const error = failures.get(op)?.shift();
    if (error) throw error;
  };
  const text = (strings: TemplateStringsArray) => strings.join('$?').replace(/\s+/g, ' ').trim();

  const movementView = (m: FakeMovement, select?: Record<string, unknown>): Record<string, unknown> => {
    const ingredient = ingredients.find((i) => i.id === m.ingredientId);
    const actor = users.find((u) => u.id === m.actorId);
    const full: Record<string, unknown> = {
      ...m,
      ingredient: { name: ingredient?.name ?? '?', unit: ingredient?.unit ?? 'G' },
      actor: { id: m.actorId, fullName: actor?.fullName ?? '?' },
    };
    return select ? Object.fromEntries(Object.keys(select).map((k) => [k, full[k]])) : full;
  };
  const ingredientView = (i: FakeStockIngredient, select?: Record<string, unknown>) =>
    select ? Object.fromEntries(Object.keys(select).map((k) => [k, i[k as keyof FakeStockIngredient]])) : { ...i };

  const inventoryMovement = {
    findUnique: ({
      where,
      select,
    }: {
      where: { id?: string; idempotencyKey?: string };
      select?: Record<string, unknown>;
    }) =>
      settle(() => {
        step('lookup');
        const row = movements.find((m) =>
          where.id !== undefined ? m.id === where.id : m.idempotencyKey === where.idempotencyKey,
        );
        return row ? movementView(row, select) : null;
      }),
    findUniqueOrThrow: ({ where, select }: { where: { id: string }; select?: Record<string, unknown> }) =>
      settle(() => {
        const row = movements.find((m) => m.id === where.id);
        if (!row) throw Object.assign(new Error('No record found'), { code: 'P2025' });
        return movementView(row, select);
      }),
    create: ({ data }: { data: Omit<FakeMovement, 'id' | 'createdAt' | 'orderId'> & { orderId?: string | null } }) =>
      settle(() => {
        step('movementCreate');
        if (data.idempotencyKey !== null && movements.some((m) => m.idempotencyKey === data.idempotencyKey)) {
          throw prismaUniqueError('inventory_movements_idempotency_key_key');
        }
        const row: FakeMovement = { orderId: null, ...data, id: randomUUID(), createdAt: nextTimestamp() };
        movements.push(row);
        return { id: row.id };
      }),
  };

  const ingredient = {
    findMany: ({ where }: { where: Record<string, unknown> }) => settle(() => alertTables.findStockStates(where)),
    findUnique: ({ where, select }: { where: { id: string }; select?: Record<string, unknown> }) =>
      settle(() => {
        const row = ingredients.find((i) => i.id === where.id);
        return row ? ingredientView(row, select) : null;
      }),
    findUniqueOrThrow: ({ where, select }: { where: { id: string }; select?: Record<string, unknown> }) =>
      settle(() => {
        const row = ingredients.find((i) => i.id === where.id);
        if (!row) throw Object.assign(new Error('No record found'), { code: 'P2025' });
        return ingredientView(row, select);
      }),
    update: ({
      where,
      data,
    }: {
      where: { id: string };
      data: { stockQuantity?: string; stockVersion?: { increment: number } };
    }) =>
      settle(() => {
        step('update');
        const row = ingredients.find((i) => i.id === where.id);
        if (!row) throw Object.assign(new Error('No record found'), { code: 'P2025' });
        if (data.stockQuantity !== undefined) row.stockQuantity = data.stockQuantity;
        if (data.stockVersion !== undefined) row.stockVersion += BigInt(data.stockVersion.increment);
        return { id: row.id };
      }),
  };

  const $executeRaw = (strings: TemplateStringsArray) =>
    settle(() => {
      sql.push(text(strings));
      return 0;
    });

  const $queryRaw = (strings: TemplateStringsArray, ...values: unknown[]) =>
    settle((): unknown[] => {
      const statement = text(strings);
      sql.push(statement);
      if (statement.includes('FOR UPDATE')) {
        const row = ingredients.find((i) => i.id === values[0]);
        const result = row
          ? [
              {
                unit: row.unit,
                stock: row.stockQuantity,
                version: row.stockVersion.toString(),
                is_archived: row.isArchived,
              },
            ]
          : [];
        step('rowLock');
        return result;
      }
      if (statement.includes('FROM inventory_movements m')) {
        // Values: ingredientId x2, type x2, cursorAt x2, cursorId, limit (see InventoryService.history).
        const [ingredientId, , type, , cursorAt, , cursorId, limit] = values as [
          string | null,
          unknown,
          string | null,
          unknown,
          string | null,
          unknown,
          string | null,
          number,
        ];
        return [...movements]
          .filter((m) => ingredientId === null || m.ingredientId === ingredientId)
          .filter((m) => type === null || m.type === type)
          .filter(
            (m) =>
              cursorAt === null ||
              m.createdAt < cursorAt ||
              (m.createdAt === cursorAt && cursorId !== null && m.id < cursorId),
          )
          .sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1))
          .slice(0, limit)
          .map((m) => {
            const i = ingredients.find((x) => x.id === m.ingredientId);
            return {
              id: m.id,
              ingredient_id: m.ingredientId,
              ingredient_name: i?.name ?? '?',
              unit: i?.unit ?? 'G',
              type: m.type,
              quantity_delta: m.quantityDelta,
              balance_after: m.balanceAfter,
              reason: m.reason,
              order_id: m.orderId,
              actor_id: m.actorId,
              actor_name: users.find((u) => u.id === m.actorId)?.fullName ?? '?',
              created_at: m.createdAt,
            };
          });
      }
      return [];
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
  const txClient = { ingredient, inventoryMovement, ...alertTables.models, $executeRaw, $queryRaw };
  let queue: Promise<unknown> = Promise.resolve();

  return {
    ingredients,
    movements,
    alertTables,
    sql,
    hooks,
    failNext(op: Op, error: Error) {
      failures.set(op, [...(failures.get(op) ?? []), error]);
    },
    txClient,
    ...txClient,
    $disconnect: () => Promise.resolve(),
    $transaction(fn: (tx: typeof txClient) => Promise<unknown>): Promise<unknown> {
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

export type FakeInventoryDb = ReturnType<typeof createFakeInventoryDb>;
