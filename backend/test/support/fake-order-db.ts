/**
 * In-memory stand-in for the Prisma calls made by OrdersService (F11). It models the table FOR SHARE resolver query,
 * the dish + category FOR SHARE query, the orders.tracking_token_hash unique index, the order_number sequence, the
 * foreign keys and CHECK constraints of orders / order_items / order_ingredient_requirements, serialises interactive
 * transactions (a conservative stand-in for row and advisory locks) and rolls back on error. Real PostgreSQL behaviour
 * (locks, races, constraints) is covered by test/db-isolated/f11-orders.db-spec.ts.
 */
import { randomUUID } from 'node:crypto';
import { generateOrderingToken } from '../../src/tables/ordering-token.js';

export interface FakeOrderTable {
  id: string;
  number: number;
  label: string | null;
  isActive: boolean;
  orderingTokenHash: string | null;
}

export interface FakeOrderCategory {
  id: string;
  isActive: boolean;
}

export interface FakeOrderDish {
  id: string;
  categoryId: string;
  name: string;
  price: string;
  isAvailable: boolean;
  isArchived: boolean;
}

export interface FakeOrderIngredient {
  id: string;
  /** Never read or written by order placement (D4); tests assert it is unchanged. */
  stock: string;
}

export interface FakeRecipeRow {
  menuItemId: string;
  ingredientId: string;
  quantityPerDish: string;
}

export interface FakeStoredOrder {
  id: string;
  orderNumber: number;
  tableId: string;
  status: 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';
  paymentStatus: 'UNPAID' | 'PAID';
  trackingTokenHash: string;
  subtotal: string;
  inventoryDeductedAt: Date | null;
  createdAt: Date;
}

export interface FakeStoredItem {
  id: string;
  orderId: string;
  menuItemId: string;
  nameSnapshot: string;
  unitPriceSnapshot: string;
  quantity: number;
  instructions: string | null;
}

export interface FakeRequirement {
  orderId: string;
  ingredientId: string;
  requiredQuantity: string;
}

/** A table with a fresh ordering token; returns the raw token for requests. */
export function fakeOrderTable(overrides: Partial<FakeOrderTable> = {}): { table: FakeOrderTable; token: string } {
  const { token, tokenHash } = generateOrderingToken();
  return {
    table: { id: randomUUID(), number: 1, label: null, isActive: true, orderingTokenHash: tokenHash, ...overrides },
    token,
  };
}

/** Decimal-like value with toFixed, as Prisma returns for DECIMAL columns. */
const decimal = (text: string) => ({ toFixed: (digits: number) => Number(text).toFixed(digits), toString: () => text });

const fail = (message: string, extra: Record<string, unknown> = {}): Error => Object.assign(new Error(message), extra);

export function createFakeOrderDb(seed: {
  tables?: FakeOrderTable[];
  categories?: FakeOrderCategory[];
  dishes?: FakeOrderDish[];
  ingredients?: FakeOrderIngredient[];
  recipes?: FakeRecipeRow[];
  orders?: FakeStoredOrder[];
}) {
  const state = {
    tables: [...(seed.tables ?? [])],
    categories: [...(seed.categories ?? [])],
    dishes: [...(seed.dishes ?? [])],
    ingredients: [...(seed.ingredients ?? [])],
    recipes: [...(seed.recipes ?? [])],
    orders: [...(seed.orders ?? [])],
    items: [] as FakeStoredItem[],
    requirements: [] as FakeRequirement[],
  };
  let sequence = 100 + state.orders.length;
  const sql: string[] = [];
  const hooks: { beforeInsert?: () => void } = {};
  const queuedFailures: Error[] = [];

  const run = <T>(fn: () => T): Promise<T> => {
    try {
      return Promise.resolve(fn());
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  };

  const order = {
    count: (args: { where: { tableId: string; status: string } }) =>
      run(() => state.orders.filter((o) => o.tableId === args.where.tableId && o.status === args.where.status).length),
    findUnique: (args: { where: { trackingTokenHash: string } }) =>
      run(() => {
        const found = state.orders.find((o) => o.trackingTokenHash === args.where.trackingTokenHash);
        if (found === undefined) return null;
        return {
          orderNumber: found.orderNumber,
          status: found.status,
          createdAt: found.createdAt,
          tableId: found.tableId,
          items: state.items
            .filter((i) => i.orderId === found.id)
            .map((i) => ({ ...i, unitPriceSnapshot: decimal(i.unitPriceSnapshot) })),
        };
      }),
    /** F15 guest tracking. */
    findMany: (args: { where: { trackingTokenHash: { in: string[] } } }) =>
      run(() =>
        state.orders
          .filter((o) => args.where.trackingTokenHash.in.includes(o.trackingTokenHash))
          .sort((a, b) => b.orderNumber - a.orderNumber)
          .map((o) => {
            const table = state.tables.find((t) => t.id === o.tableId);
            return {
              ...o,
              table: { number: table?.number ?? 0, label: table?.label ?? null },
              items: state.items
                .filter((i) => i.orderId === o.id)
                .map((i) => ({ ...i, unitPriceSnapshot: decimal(i.unitPriceSnapshot) })),
            };
          }),
      ),
    create: (args: { data: { tableId: string; trackingTokenHash: string; subtotal: string } }) =>
      run(() => {
        hooks.beforeInsert?.();
        if (!state.tables.some((t) => t.id === args.data.tableId))
          throw fail('FK orders_table_id_fkey', { code: 'P2003' });
        if (state.orders.some((o) => o.trackingTokenHash === args.data.trackingTokenHash)) {
          throw fail('Unique constraint failed', {
            code: 'P2002',
            meta: { driverAdapterError: { cause: { constraint: { index: 'orders_tracking_token_hash_key' } } } },
          });
        }
        if (!/^\d+\.\d{2}$/.test(args.data.subtotal)) throw fail('fake-order-db: subtotal must be "N.dd"');
        const row: FakeStoredOrder = {
          id: randomUUID(),
          orderNumber: ++sequence,
          tableId: args.data.tableId,
          status: 'PENDING',
          paymentStatus: 'UNPAID',
          trackingTokenHash: args.data.trackingTokenHash,
          subtotal: args.data.subtotal,
          inventoryDeductedAt: null,
          createdAt: new Date('2026-12-21T12:00:00.000Z'),
        };
        state.orders.push(row);
        return { id: row.id, orderNumber: row.orderNumber, status: row.status, createdAt: row.createdAt };
      }),
  };

  const orderItem = {
    createMany: (args: { data: Omit<FakeStoredItem, 'id'>[] }) =>
      run(() => {
        for (const row of args.data) {
          if (!state.orders.some((o) => o.id === row.orderId))
            throw fail('FK order_items_order_id_fkey', { code: 'P2003' });
          if (!state.dishes.some((d) => d.id === row.menuItemId))
            throw fail('FK order_items_menu_item_id_fkey', { code: 'P2003' });
          if (!Number.isInteger(row.quantity) || row.quantity <= 0)
            throw fail('CHECK order_items_quantity_positive_chk');
          if (!/^\d+\.\d{2}$/.test(row.unitPriceSnapshot)) throw fail('fake-order-db: unit price must be "N.dd"');
          if (row.nameSnapshot.trim() === '') throw fail('CHECK order_items_name_snapshot_not_blank_chk');
          state.items.push({ id: randomUUID(), ...row });
        }
        return { count: args.data.length };
      }),
  };

  const orderIngredientRequirement = {
    createMany: (args: { data: FakeRequirement[] }) =>
      run(() => {
        for (const row of args.data) {
          if (!state.ingredients.some((i) => i.id === row.ingredientId))
            throw fail('FK requirement ingredient', { code: 'P2003' });
          if (state.requirements.some((r) => r.orderId === row.orderId && r.ingredientId === row.ingredientId)) {
            throw fail('Unique constraint failed', { code: 'P2002' });
          }
          if (!/^\d+\.\d{3}$/.test(row.requiredQuantity) || Number(row.requiredQuantity) <= 0) {
            throw fail('CHECK order_ingredient_requirements_quantity_positive_chk');
          }
          state.requirements.push({ ...row });
        }
        return { count: args.data.length };
      }),
  };

  const recipeIngredient = {
    findMany: (args: { where: { menuItemId: { in: string[] } } }) =>
      run(() =>
        state.recipes
          .filter((r) => args.where.menuItemId.in.includes(r.menuItemId))
          .map((r) => ({ ...r, quantityPerDish: decimal(r.quantityPerDish) })),
      ),
  };

  const $executeRaw = (strings: TemplateStringsArray): Promise<number> =>
    run(() => {
      sql.push(strings.join('?'));
      return 0;
    });

  const $queryRaw = (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> =>
    run(() => {
      const text = strings.join('?');
      sql.push(text);
      if (text.includes('FROM restaurant_tables') && text.includes('FOR SHARE')) {
        const row = state.tables.find((t) => t.orderingTokenHash === values[0] && t.isActive);
        return row ? [{ id: row.id, number: row.number, label: row.label }] : [];
      }
      if (text.includes('FROM menu_items') && text.includes('FOR SHARE')) {
        const ids = values[0] as string[];
        return state.dishes
          .filter((d) => ids.includes(d.id))
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((d) => ({
            id: d.id,
            name: d.name,
            price: decimal(d.price),
            is_available: d.isAvailable,
            is_archived: d.isArchived,
            category_active: state.categories.find((c) => c.id === d.categoryId)?.isActive ?? false,
          }));
      }
      throw new Error(`fake-order-db: unexpected query ${text}`);
    });

  /** Transaction client: like Prisma 7, no $disconnect (resolveOrderableTable rejects the global client). */
  const tx = { order, orderItem, orderIngredientRequirement, recipeIngredient, $executeRaw, $queryRaw };
  let queue: Promise<unknown> = Promise.resolve();
  const transactions: unknown[] = [];

  const $transaction = <T>(fn: (client: typeof tx) => Promise<T>, options?: unknown): Promise<T> => {
    transactions.push(options);
    const go = async (): Promise<T> => {
      const failure = queuedFailures.shift();
      if (failure !== undefined) throw failure;
      const snapshot = JSON.stringify({ ...state, tables: undefined });
      const counter = sequence;
      try {
        return await fn(tx);
      } catch (error: unknown) {
        const restored = JSON.parse(snapshot, (key, value: unknown) =>
          key === 'createdAt' && typeof value === 'string' ? new Date(value) : value,
        ) as typeof state;
        state.orders.splice(0, state.orders.length, ...restored.orders);
        state.items.splice(0, state.items.length, ...restored.items);
        state.requirements.splice(0, state.requirements.length, ...restored.requirements);
        sequence = counter;
        throw error;
      }
    };
    const result = queue.then(go, go);
    queue = result.catch(() => undefined);
    return result;
  };

  return {
    ...tx,
    $transaction,
    $connect: () => Promise.resolve(),
    $disconnect: () => Promise.resolve(),
    state,
    sql,
    hooks,
    transactions,
    failNextTransaction: (error: Error) => {
      queuedFailures.push(error);
    },
  };
}

export type FakeOrderDb = ReturnType<typeof createFakeOrderDb>;
