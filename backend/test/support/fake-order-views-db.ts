/**
 * In-memory stand-in for the Prisma reads made by OrderViewsService (F15). It evaluates the where / orderBy / take
 * arguments and returns ONLY the selected fields, so a test also proves which columns a role's query reads.
 */
import { randomUUID } from 'node:crypto';

type Row = Record<string, unknown>;
export type FakeViewStatus = 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';

const decimal = (text: string) => ({ toFixed: (digits: number) => Number(text).toFixed(digits) });
const numeric = (value: unknown): number => (value instanceof Date ? value.getTime() : Number(value));

function matchesField(value: unknown, condition: unknown): boolean {
  if (typeof condition !== 'object' || condition === null || condition instanceof Date) return value === condition;
  return Object.entries(condition).every(([op, expected]) => {
    if (op === 'in') return (expected as unknown[]).includes(value);
    if (value === null || value === undefined) return false;
    if (op === 'gte') return numeric(value) >= numeric(expected);
    if (op === 'gt') return numeric(value) > numeric(expected);
    if (op === 'lt') return numeric(value) < numeric(expected);
    throw new Error(`fake-order-views-db: unsupported operator ${op}`);
  });
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'AND') return (condition as Row[]).every((part) => matches(row, part));
    if (key === 'OR') return (condition as Row[]).some((part) => matches(row, part));
    return matchesField(row[key], condition);
  });
}

function project(value: unknown, select: Row): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map((entry) => project(entry, select));
  return Object.fromEntries(
    Object.entries(select).map(([key, wanted]) => {
      const field = (value as Row)[key];
      return [key, wanted === true ? field : project(field, (wanted as { select: Row }).select)];
    }),
  );
}

interface FindArgs {
  where: Row;
  select: Row;
  orderBy?: { orderNumber: 'asc' | 'desc' };
  take?: number;
}

export function createFakeOrderViewsDb() {
  const orders: Row[] = [];
  const queries: FindArgs[] = [];

  /** Adds an order whose timestamps are consistent with its status. */
  function add(status: FakeViewStatus, options: { hoursAgo?: number; servedById?: string; note?: string } = {}) {
    const orderNumber = 101 + orders.length;
    const at = new Date(Date.now() - (options.hoursAgo ?? 1) * 3_600_000);
    const accepted = status === 'PREPARING' || status === 'READY' || status === 'SERVED';
    const ready = status === 'READY' || status === 'SERVED';
    const row = {
      id: randomUUID(),
      orderNumber,
      status,
      paymentStatus: 'UNPAID',
      trackingTokenHash: `secret-hash-${String(orderNumber)}`,
      subtotal: decimal('2401.00'),
      createdAt: at,
      acceptedAt: accepted ? at : null,
      acceptedBy: accepted ? { id: 'cook-id', fullName: 'Cook Name', passwordHash: 'secret' } : null,
      readyAt: ready ? at : null,
      readyBy: ready ? { id: 'cook-id', fullName: 'Cook Name' } : null,
      servedAt: status === 'SERVED' ? at : null,
      servedById: status === 'SERVED' ? (options.servedById ?? 'someone') : null,
      servedBy: status === 'SERVED' ? { id: 'waiter-id', fullName: 'Waiter Name' } : null,
      cancelledAt: status === 'CANCELLED' ? at : null,
      cancelledBy: status === 'CANCELLED' ? { id: 'owner-id', fullName: 'Owner Name' } : null,
      cancelReason: status === 'CANCELLED' ? 'Guest left' : null,
      table: { id: 'table-id', number: 4, label: 'Patio', orderingTokenHash: 'secret-table-hash' },
      items: [
        {
          id: 'i-2',
          nameSnapshot: 'Pizza',
          unitPriceSnapshot: decimal('1200.50'),
          quantity: 2,
          instructions: options.note ?? null,
        },
      ],
    };
    orders.push(row);
    return row;
  }

  const order = {
    findMany: (args: FindArgs) => {
      queries.push(args);
      const sign = args.orderBy?.orderNumber === 'asc' ? 1 : -1;
      return Promise.resolve(
        orders
          .filter((row) => matches(row, args.where))
          .sort((a, b) => sign * (Number(a.orderNumber) - Number(b.orderNumber)))
          .slice(0, args.take)
          .map((row) => project(row, args.select)),
      );
    },
    findUnique: (args: FindArgs) => {
      queries.push(args);
      const row = orders.find((candidate) => matches(candidate, args.where));
      return Promise.resolve(row === undefined ? null : project(row, args.select));
    },
  };
  return { order, add, orders, queries };
}

export type FakeOrderViewsDb = ReturnType<typeof createFakeOrderViewsDb>;
