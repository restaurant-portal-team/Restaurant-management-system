/**
 * In-memory stand-in for the Prisma calls made by KitchenService (F12, F13) and WaiterService (F14). It models the order FOR UPDATE and
 * ingredient FOR UPDATE raw queries, the conditional order update, the inventory_movements unique index
 * (order_id, ingredient_id, type), the stock / balance / sign CHECK constraints and the orders state CHECKs that F12
 * touches. Interactive transactions are serialised (a conservative stand-in for row locks) and roll back on error.
 * Real PostgreSQL behaviour (locks, races, constraints) is covered by test/db-isolated/f12-kitchen.db-spec.ts.
 */
import { randomUUID } from 'node:crypto';
import { createFakeAlertTables } from './fake-stock-alerts-db.js';

type Status = 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';
type Unit = 'G' | 'ML' | 'PCS';

export interface FakeKitchenIngredient {
  id: string;
  name: string;
  unit: Unit;
  /** Canonical "N.ddd" text. */
  stock: string;
  minimumStock: string;
  stockVersion: bigint;
  isArchived: boolean;
}

export interface FakeKitchenOrder {
  id: string;
  orderNumber: number;
  tableId: string;
  status: Status;
  acceptedById: string | null;
  acceptedAt: Date | null;
  inventoryDeductedAt: Date | null;
  readyById: string | null;
  readyAt: Date | null;
  servedById: string | null;
  servedAt: Date | null;
  /** Never written by F12-F14; present so tests can prove it stays UNPAID. */
  paymentStatus: 'UNPAID' | 'PAID';
  version: number;
  createdAt: Date;
}

export interface FakeKitchenItem {
  orderId: string;
  nameSnapshot: string;
  quantity: number;
  instructions: string | null;
  createdAt: Date;
}

export interface FakeKitchenMovement {
  id: string;
  ingredientId: string;
  orderId: string | null;
  type: string;
  quantityDelta: string;
  balanceAfter: string;
  actorId: string;
}

interface State {
  ingredients: FakeKitchenIngredient[];
  orders: FakeKitchenOrder[];
  items: FakeKitchenItem[];
  requirements: { orderId: string; ingredientId: string; requiredQuantity: string }[];
  movements: FakeKitchenMovement[];
}

const SCALE = 1000n;
const toT = (text: string): bigint => {
  const negative = text.startsWith('-');
  const [whole = '0', fraction = ''] = (negative ? text.slice(1) : text).split('.');
  const value = BigInt(whole) * SCALE + BigInt(fraction.padEnd(3, '0').slice(0, 3));
  return negative ? -value : value;
};
const fromT = (value: bigint): string => `${(value / SCALE).toString()}.${(value % SCALE).toString().padStart(3, '0')}`;
const decimal = (text: string) => ({ toFixed: (digits: number) => Number(text).toFixed(digits), toString: () => text });
const fail = (message: string, extra: Record<string, unknown> = {}): Error => Object.assign(new Error(message), extra);

export function kitchenIngredient(overrides: Partial<FakeKitchenIngredient> = {}): FakeKitchenIngredient {
  return {
    id: randomUUID(),
    name: 'Flour',
    unit: 'G',
    stock: '1000.000',
    minimumStock: '0.000',
    stockVersion: 0n,
    isArchived: false,
    ...overrides,
  };
}

export function createFakeKitchenDb(seed: {
  tables: { id: string; number: number; label: string | null }[];
  ingredients?: FakeKitchenIngredient[];
  users?: string[];
}) {
  let state: State = { ingredients: seed.ingredients ?? [], orders: [], items: [], requirements: [], movements: [] };
  const users = new Set(seed.users ?? []);
  const alertTables = createFakeAlertTables(() => state.ingredients.map((i) => ({ ...i, stockQuantity: i.stock })));
  let nextNumber = 1;
  const sql: string[] = [];
  const hooks: { beforeOrderUpdate?: () => void; afterOrderUpdate?: () => void; failNextTransaction?: Error } = {};

  const clone = (s: State): State => ({
    ingredients: s.ingredients.map((r) => ({ ...r })),
    orders: s.orders.map((r) => ({ ...r })),
    items: s.items.map((r) => ({ ...r })),
    requirements: s.requirements.map((r) => ({ ...r })),
    movements: s.movements.map((r) => ({ ...r })),
  });

  /** Places a PENDING order (the F11 result) with item and requirement snapshots. */
  function addOrder(input: {
    tableId: string;
    items: { name: string; quantity: number; instructions?: string | null }[];
    requirements: { ingredientId: string; quantity: string }[];
    createdAt?: Date;
  }): FakeKitchenOrder {
    const order: FakeKitchenOrder = {
      id: randomUUID(),
      orderNumber: nextNumber++,
      tableId: input.tableId,
      status: 'PENDING',
      acceptedById: null,
      acceptedAt: null,
      inventoryDeductedAt: null,
      readyById: null,
      readyAt: null,
      servedById: null,
      servedAt: null,
      paymentStatus: 'UNPAID',
      version: 0,
      createdAt: input.createdAt ?? new Date(Date.UTC(2026, 11, 21, 12, 0, nextNumber)),
    };
    state.orders.push(order);
    for (const item of input.items) {
      state.items.push({
        orderId: order.id,
        nameSnapshot: item.name,
        quantity: item.quantity,
        instructions: item.instructions ?? null,
        createdAt: order.createdAt,
      });
    }
    for (const r of input.requirements) {
      state.requirements.push({ orderId: order.id, ingredientId: r.ingredientId, requiredQuantity: r.quantity });
    }
    return order;
  }

  const view = (order: FakeKitchenOrder) => {
    const table = seed.tables.find((t) => t.id === order.tableId);
    if (table === undefined) throw fail('fake: missing table');
    return {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      createdAt: order.createdAt,
      acceptedAt: order.acceptedAt,
      readyAt: order.readyAt,
      table: { number: table.number, label: table.label },
      items: state.items
        .filter((i) => i.orderId === order.id)
        .map((i) => ({
          nameSnapshot: i.nameSnapshot,
          quantity: i.quantity,
          instructions: i.instructions,
          createdAt: i.createdAt,
        })),
    };
  };

  const order = {
    findMany: (args: {
      where: { status: Status };
      orderBy: Partial<Record<'createdAt' | 'acceptedAt' | 'readyAt' | 'orderNumber', 'asc'>>[];
      take: number;
    }) =>
      Promise.resolve(
        state.orders
          .filter((o) => o.status === args.where.status)
          .sort((a, b) => {
            for (const key of args.orderBy.flatMap((o) => Object.keys(o) as (keyof typeof o)[])) {
              const difference = Number(a[key]) - Number(b[key]);
              if (difference !== 0) return difference;
            }
            return 0;
          })
          .slice(0, args.take)
          .map(view),
      ),
    findUniqueOrThrow: (args: { where: { id: string } }) => {
      const found = state.orders.find((o) => o.id === args.where.id);
      return found === undefined
        ? Promise.reject(fail('fake: not found', { code: 'P2025' }))
        : Promise.resolve(view(found));
    },
    updateMany: (args: {
      where: { id: string; status: Status; servedById?: null };
      data: { status: Status } & Partial<
        Pick<
          FakeKitchenOrder,
          'acceptedById' | 'acceptedAt' | 'inventoryDeductedAt' | 'readyById' | 'readyAt' | 'servedById' | 'servedAt'
        >
      >;
    }) => {
      hooks.beforeOrderUpdate?.();
      const target = state.orders.find(
        (o) =>
          o.id === args.where.id &&
          o.status === args.where.status &&
          (args.where.servedById === undefined || o.servedById === args.where.servedById),
      );
      if (target === undefined) return Promise.resolve({ count: 0 });
      for (const actor of [args.data.acceptedById, args.data.readyById, args.data.servedById]) {
        if (typeof actor === 'string' && !users.has(actor)) {
          return Promise.reject(fail('fake FK actor', { code: 'P2003' }));
        }
      }
      Object.assign(target, args.data, { version: target.version + 1 });
      hooks.afterOrderUpdate?.();
      return Promise.resolve({ count: 1 });
    },
  };

  const orderIngredientRequirement = {
    findMany: (args: { where: { orderId: string } }) =>
      Promise.resolve(
        state.requirements
          .filter((r) => r.orderId === args.where.orderId)
          .map((r) => ({ ingredientId: r.ingredientId, requiredQuantity: decimal(r.requiredQuantity) })),
      ),
  };

  const ingredient = {
    findMany: (args: { where: Record<string, unknown> }) => Promise.resolve(alertTables.findStockStates(args.where)),
    update: (args: { where: { id: string }; data: { stockQuantity: string; stockVersion: { increment: number } } }) => {
      const row = state.ingredients.find((i) => i.id === args.where.id);
      if (row === undefined) return Promise.reject(fail('fake: missing ingredient', { code: 'P2025' }));
      if (toT(args.data.stockQuantity) < 0n)
        return Promise.reject(fail('violates check ingredients_stock_non_negative_chk'));
      row.stock = args.data.stockQuantity;
      row.stockVersion += BigInt(args.data.stockVersion.increment);
      return Promise.resolve({ id: row.id });
    },
  };

  const inventoryMovement = {
    create: (args: { data: Omit<FakeKitchenMovement, 'id'> }) => {
      const d = args.data;
      if (
        state.movements.some((m) => m.orderId === d.orderId && m.ingredientId === d.ingredientId && m.type === d.type)
      ) {
        return Promise.reject(fail('Unique constraint failed', { code: 'P2002' }));
      }
      if (d.type === 'STOCK_OUT' && (toT(d.quantityDelta) >= 0n || d.orderId === null)) {
        return Promise.reject(fail('violates check inventory_movements_sign_by_type_chk'));
      }
      if (toT(d.balanceAfter) < 0n) return Promise.reject(fail('violates check balance_non_negative'));
      const movement = { id: randomUUID(), ...d };
      state.movements.push(movement);
      return Promise.resolve({ id: movement.id });
    },
  };

  const text = (strings: TemplateStringsArray) => strings.join('$?').replace(/\s+/g, ' ').trim();
  const $executeRaw = (strings: TemplateStringsArray) => {
    sql.push(text(strings));
    return Promise.resolve(0);
  };
  const $queryRaw = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const statement = text(strings);
    sql.push(statement);
    if (statement.includes('FROM orders') && statement.includes('FOR UPDATE')) {
      const row = state.orders.find((o) => o.id === values[0]);
      return Promise.resolve(
        row === undefined
          ? []
          : [
              {
                id: row.id,
                order_number: row.orderNumber,
                status: row.status,
                accepted_by_id: row.acceptedById,
                ready_by_id: row.readyById,
                served_by_id: row.servedById,
              },
            ],
      );
    }
    if (statement.includes('FROM ingredients') && statement.includes('FOR UPDATE')) {
      const ids = values[0] as string[];
      return Promise.resolve(
        state.ingredients
          .filter((i) => ids.includes(i.id))
          .sort((a, b) => (a.id < b.id ? -1 : 1))
          .map((i) => ({ id: i.id, name: i.name, unit: i.unit, stock: i.stock, is_archived: i.isArchived })),
      );
    }
    return Promise.reject(fail(`fake: unexpected query ${statement}`));
  };

  const txClient = {
    order,
    orderIngredientRequirement,
    ingredient,
    inventoryMovement,
    ...alertTables.models,
    $executeRaw,
    $queryRaw,
  };
  let queue: Promise<unknown> = Promise.resolve();
  let transactions = 0;
  const $transaction = <T>(fn: (tx: typeof txClient) => Promise<T>): Promise<T> => {
    const run = async () => {
      transactions += 1;
      if (hooks.failNextTransaction !== undefined) {
        const error = hooks.failNextTransaction;
        hooks.failNextTransaction = undefined;
        throw error;
      }
      const snapshot = clone(state);
      const alertSnapshot = alertTables.snapshot();
      try {
        return await fn(txClient);
      } catch (error: unknown) {
        state = snapshot;
        alertTables.restore(alertSnapshot);
        throw error;
      }
    };
    const result = queue.then(run, run);
    queue = result.catch(() => undefined);
    return result;
  };

  return {
    ...txClient,
    $transaction,
    txClient,
    addOrder,
    alertTables,
    hooks,
    sql,
    get state(): State {
      return state;
    },
    get transactions(): number {
      return transactions;
    },
    fromT,
  };
}

export type FakeKitchenDb = ReturnType<typeof createFakeKitchenDb>;
