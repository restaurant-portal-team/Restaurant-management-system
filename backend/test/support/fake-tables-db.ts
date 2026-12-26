/**
 * In-memory stand-in for the Prisma calls used by TablesService and resolveOrderableTable (F06).
 * Supports exactly the query shapes those use, emulates transaction rollback (snapshot/restore), records every
 * raw SQL statement and transaction option, and can inject Prisma-shaped errors. No database is touched.
 *
 * Real PostgreSQL behaviour (advisory lock, FOR UPDATE / FOR SHARE, unique indexes, concurrency) is verified
 * separately against the isolated test database (test/db-isolated/f06-tables-concurrency.db-spec.ts).
 */
import { randomUUID } from 'node:crypto';

export interface FakeTable {
  id: string;
  number: number;
  label: string | null;
  isActive: boolean;
  orderingTokenHash: string | null;
  orderingTokenRotatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface FakeOrder {
  id: string;
  tableId: string;
  status: 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';
  paymentStatus: 'UNPAID' | 'PAID';
}

type Op = 'lock' | 'count' | 'create' | 'update' | 'updateMany' | 'rowLock' | 'list';

export function prismaUniqueError(index: string): Error {
  return Object.assign(new Error('Unique constraint failed'), {
    code: 'P2002',
    meta: { driverAdapterError: { cause: { kind: 'UniqueConstraintViolation', constraint: { index } } } },
  });
}

export function prismaDbError(code: string, sqlState: string): Error {
  return Object.assign(new Error('Database error'), {
    code,
    meta: { driverAdapterError: { cause: { originalCode: sqlState } } },
  });
}

function sqlText(strings: TemplateStringsArray): string {
  return strings.join('$?').replace(/\s+/g, ' ').trim();
}

function pick(row: FakeTable, select?: Record<string, boolean>): Record<string, unknown> {
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).map((key) => [key, row[key as keyof FakeTable]]));
}

type Cond = Record<string, unknown>;

/** Runs fn synchronously and returns its result (or thrown error) as a promise, like a Prisma call. */
function settle<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error: unknown) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

function matchesOrder(order: FakeOrder, where: Cond = {}): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'OR') return (condition as Cond[]).some((branch) => matchesOrder(order, branch));
    const value = order[key as keyof FakeOrder];
    if (typeof condition === 'object' && condition !== null && 'in' in condition) {
      return (condition as { in: unknown[] }).in.includes(value);
    }
    return value === condition;
  });
}

function matchesTable(row: FakeTable, where: Cond = {}): boolean {
  return Object.entries(where).every(([key, condition]) => {
    const value = row[key as keyof FakeTable];
    if (condition === null) return value === null;
    return value === condition;
  });
}

export function createFakeTablesDb(initialTables: Partial<FakeTable>[] = [], initialOrders: FakeOrder[] = []) {
  const tables: FakeTable[] = initialTables.map((t) => fakeTable(t));
  const orders: FakeOrder[] = initialOrders.map((o) => ({ ...o }));
  const sql: string[] = [];
  const transactions: { kind: 'batch' | 'interactive'; options: unknown }[] = [];
  const failures = new Map<Op, Error[]>();
  const hooks: Partial<Record<Op, () => void>> = {};

  const step = (op: Op): void => {
    hooks[op]?.();
    const queued = failures.get(op);
    const error = queued?.shift();
    if (error) throw error;
  };

  const assertUnique = (candidate: FakeTable, ignoreId?: string): void => {
    for (const other of tables) {
      if (other.id === ignoreId) continue;
      if (other.number === candidate.number) throw prismaUniqueError('restaurant_tables_number_key');
      if (candidate.orderingTokenHash !== null && other.orderingTokenHash === candidate.orderingTokenHash) {
        throw prismaUniqueError('restaurant_tables_ordering_token_hash_key');
      }
    }
  };

  const restaurantTable = {
    findMany: ({ select, take }: { select?: Record<string, boolean>; take?: number } = {}) =>
      settle(() => {
        step('list');
        return [...tables]
          .sort((a, b) => a.number - b.number)
          .slice(0, take ?? tables.length)
          .map((row) => pick(row, select));
      }),
    findUnique: ({ where, select }: { where: { id: string }; select?: Record<string, boolean> }) =>
      settle(() => {
        const row = tables.find((t) => t.id === where.id);
        return row ? pick(row, select) : null;
      }),
    count: () =>
      settle(() => {
        step('count');
        return tables.length;
      }),
    create: ({ data, select }: { data: Partial<FakeTable>; select?: Record<string, boolean> }) =>
      settle(() => {
        step('create');
        const row = fakeTable({ ...data, id: randomUUID() });
        assertUnique(row);
        tables.push(row);
        return pick(row, select);
      }),
    update: ({
      where,
      data,
      select,
    }: {
      where: { id: string };
      data: Partial<FakeTable>;
      select?: Record<string, boolean>;
    }) =>
      settle(() => {
        step('update');
        const row = tables.find((t) => t.id === where.id);
        if (!row) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
        assertUnique({ ...row, ...data }, row.id);
        Object.assign(row, data, { updatedAt: new Date() });
        return pick(row, select);
      }),
    updateMany: ({ where, data }: { where: Cond; data: Partial<FakeTable> }) =>
      settle(() => {
        step('updateMany');
        const hits = tables.filter((t) => matchesTable(t, where));
        for (const row of hits) assertUnique({ ...row, ...data }, row.id);
        for (const row of hits) Object.assign(row, data, { updatedAt: new Date() });
        return { count: hits.length };
      }),
  };

  const order = {
    groupBy: ({ where }: { where?: Cond }) =>
      settle(() => {
        const counts = new Map<string, number>();
        for (const o of orders.filter((x) => matchesOrder(x, where)))
          counts.set(o.tableId, (counts.get(o.tableId) ?? 0) + 1);
        return [...counts].map(([tableId, n]) => ({ tableId, _count: { _all: n } }));
      }),
    count: ({ where }: { where?: Cond }) => settle(() => orders.filter((x) => matchesOrder(x, where)).length),
  };

  const $executeRaw = (strings: TemplateStringsArray) =>
    settle(() => {
      const text = sqlText(strings);
      sql.push(text);
      if (text.includes('pg_advisory_xact_lock')) step('lock');
      return 1;
    });

  const $queryRaw = (strings: TemplateStringsArray, ...values: unknown[]) =>
    settle((): unknown[] => {
      const text = sqlText(strings);
      sql.push(text);
      if (text.includes('FOR UPDATE')) {
        const row = tables.find((t) => t.id === values[0]);
        const result = row ? [{ hash: row.orderingTokenHash, issued_at: row.orderingTokenRotatedAt }] : [];
        step('rowLock');
        return result;
      }
      if (text.includes('FOR SHARE')) {
        const row = tables.find((t) => t.orderingTokenHash === values[0] && t.isActive);
        return row ? [{ id: row.id, number: row.number, label: row.label }] : [];
      }
      return [];
    });

  const snapshot = () => ({ tables: tables.map((t) => ({ ...t })), orders: orders.map((o) => ({ ...o })) });
  const restore = (state: ReturnType<typeof snapshot>) => {
    tables.splice(0, tables.length, ...state.tables);
    orders.splice(0, orders.length, ...state.orders);
  };

  /** Transaction client: like Prisma 7, it keeps $transaction but hides $connect/$disconnect. */
  const txClient = { restaurantTable, order, $executeRaw, $queryRaw, $transaction: undefined as unknown };

  // Interactive transactions run one at a time (a conservative stand-in for PostgreSQL row/advisory locks).
  let queue: Promise<unknown> = Promise.resolve();

  const db = {
    tables,
    orders,
    sql,
    transactions,
    hooks,
    failNext(op: Op, error: Error) {
      failures.set(op, [...(failures.get(op) ?? []), error]);
    },
    snapshot,
    restore,
    txClient,
    restaurantTable,
    order,
    $executeRaw,
    $queryRaw,
    $disconnect: () => Promise.resolve(),
    async $transaction(arg: unknown, options?: unknown): Promise<unknown> {
      if (Array.isArray(arg)) {
        transactions.push({ kind: 'batch', options });
        return Promise.all(arg as Promise<unknown>[]);
      }
      transactions.push({ kind: 'interactive', options });
      const run = async () => {
        const state = snapshot();
        try {
          return await (arg as (tx: typeof txClient) => Promise<unknown>)(txClient);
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
  txClient.$transaction = (arg: unknown, options?: unknown) => db.$transaction(arg, options);
  return db;
}

export type FakeTablesDb = ReturnType<typeof createFakeTablesDb>;

export function fakeTable(overrides: Partial<FakeTable> = {}): FakeTable {
  const created = new Date('2026-12-01T09:00:00Z');
  return {
    id: randomUUID(),
    number: 1,
    label: null,
    isActive: true,
    orderingTokenHash: null,
    orderingTokenRotatedAt: null,
    createdAt: created,
    updatedAt: created,
    ...overrides,
  };
}
