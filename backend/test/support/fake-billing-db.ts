/**
 * In-memory stand-in for the Prisma calls of BillingService (F16). Transactions run one at a time (like the order row
 * lock) and roll back on error; payments.order_id is unique; reads return ONLY the selected fields.
 */
import { randomUUID } from 'node:crypto';

export type FakeBillingStatus = 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';
type Row = Record<string, unknown>;

const decimal = (text: string) => ({ toFixed: () => text });

export interface FakeBillingOrder extends Row {
  id: string;
  orderNumber: number;
  status: FakeBillingStatus;
  paymentStatus: 'UNPAID' | 'PAID';
  version: number;
}
export interface FakePayment extends Row {
  orderId: string;
  recordedById: string;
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

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (typeof condition !== 'object' || condition === null) return row[key] === condition;
    return Object.entries(condition).every(([op, expected]) => {
      if (op === 'gt') return Number(row[key]) > Number(expected);
      if (op === 'lt') return Number(row[key]) < Number(expected);
      throw new Error(`fake-billing-db: unsupported operator ${op}`);
    });
  });
}

interface FindArgs {
  where: Row;
  select: Row;
  orderBy?: { orderNumber: 'asc' | 'desc' };
  take?: number;
}
interface PaymentData extends FakePayment {
  subtotal: string;
  discountAmount: string;
  totalAmount: string;
}

export function createFakeBillingDb(names: Record<string, string>) {
  const state = { orders: [] as FakeBillingOrder[], payments: [] as FakePayment[] };
  const hooks: { failNextTransaction: Error | null; failNextPayment: Error | null } = {
    failNextTransaction: null,
    failNextPayment: null,
  };

  function add(
    status: FakeBillingStatus = 'SERVED',
    lines: [name: string, price: string, quantity: number][] = [['Pizza', '1200.50', 2]],
    subtotal?: string,
  ): FakeBillingOrder {
    const cents = lines.reduce((sum, [, price, quantity]) => sum + Math.round(Number(price) * 100) * quantity, 0);
    const at = new Date('2026-12-24T06:00:00Z');
    const order: FakeBillingOrder = {
      id: randomUUID(),
      orderNumber: 101 + state.orders.length,
      status,
      paymentStatus: 'UNPAID',
      version: 3,
      trackingTokenHash: 'secret-hash',
      subtotal: decimal(subtotal ?? (cents / 100).toFixed(2)),
      createdAt: at,
      servedAt: status === 'SERVED' ? at : null,
      table: { id: 'table-id', number: 4, label: 'Patio', orderingTokenHash: 'secret-table-hash' },
      items: lines.map(([nameSnapshot, price, quantity]) => ({
        id: randomUUID(),
        nameSnapshot,
        unitPriceSnapshot: decimal(price),
        quantity,
        instructions: 'secret note',
      })),
    };
    state.orders.push(order);
    return order;
  }

  const withPayment = (order: FakeBillingOrder): Row => ({
    ...order,
    payment: state.payments.find((payment) => payment.orderId === order.id) ?? null,
  });
  const find = (args: FindArgs) => {
    const row = state.orders.find((order) => matches(order, args.where));
    return row === undefined ? null : project(withPayment(row), args.select);
  };

  const order = {
    findMany: (args: FindArgs) => {
      const sign = args.orderBy?.orderNumber === 'asc' ? 1 : -1;
      return Promise.resolve(
        state.orders
          .filter((row) => matches(row, args.where))
          .sort((a, b) => sign * (a.orderNumber - b.orderNumber))
          .slice(0, args.take)
          .map((row) => project(withPayment(row), args.select)),
      );
    },
    findUnique: (args: FindArgs) => Promise.resolve(find(args)),
    findUniqueOrThrow: (args: FindArgs) => {
      const row = find(args);
      return row === null ? Promise.reject(new Error('not found')) : Promise.resolve(row);
    },
    updateMany: ({ where, data }: { where: Row; data: { paymentStatus: 'PAID' } }) => {
      const rows = state.orders.filter((row) => matches(row, where));
      for (const row of rows) {
        row.paymentStatus = data.paymentStatus;
        row.version += 1;
      }
      return Promise.resolve({ count: rows.length });
    },
  };
  const payment = {
    findUnique: ({ where, select }: FindArgs) =>
      Promise.resolve(project(state.payments.find((row) => matches(row, where)) ?? null, select)),
    create: ({ data }: { data: PaymentData }) => {
      const failure = hooks.failNextPayment;
      hooks.failNextPayment = null;
      if (failure !== null) return Promise.reject(failure);
      if (state.payments.some((row) => row.orderId === data.orderId)) {
        return Promise.reject(Object.assign(new Error('unique'), { code: 'P2002' }));
      }
      state.payments.push({
        ...data,
        subtotal: decimal(data.subtotal),
        discountAmount: decimal(data.discountAmount),
        totalAmount: decimal(data.totalAmount),
        recordedBy: { fullName: names[data.recordedById] ?? 'Unknown', passwordHash: 'secret' },
      });
      return Promise.resolve({ id: 'payment-id' });
    },
  };

  const txClient = {
    order,
    payment,
    $executeRaw: () => Promise.resolve(0),
    $queryRaw: (_sql: TemplateStringsArray, id: string) =>
      Promise.resolve(
        state.orders
          .filter((row) => row.id === id)
          .map((row) => ({
            order_number: row.orderNumber,
            status: row.status,
            payment_status: row.paymentStatus,
          })),
      ),
  };

  let queue: Promise<unknown> = Promise.resolve();
  const $transaction = <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
    const run = async () => {
      const failure = hooks.failNextTransaction;
      hooks.failNextTransaction = null;
      if (failure !== null) throw failure;
      const orders = state.orders.map((row) => ({ ...row }));
      const payments = [...state.payments];
      try {
        return await fn(txClient);
      } catch (error: unknown) {
        state.orders = orders;
        state.payments = payments;
        throw error;
      }
    };
    const result = queue.then(run, run);
    queue = result.catch(() => undefined);
    return result;
  };

  return { ...txClient, txClient, $transaction, state, hooks, add };
}

export type FakeBillingDb = ReturnType<typeof createFakeBillingDb>;
