import { ApiError, apiGet, apiPost } from '../../lib/api-client';
import { isOrderStatus, type OrderStatus } from '../orders/order-status';

/** F16 owner billing. All amounts are canonical "N.dd" strings computed by the server. */
export type PaymentState = 'UNPAID' | 'PAID';

export interface BillingOrder {
  id: string;
  orderNumber: number;
  table: { number: number; label: string | null };
  itemCount: number;
  subtotal: string;
  servedAt: string | null;
  payment: { discount: string; total: string; paidAt: string } | null;
}

export interface BillingPage {
  orders: BillingOrder[];
  nextCursor: string | null;
}

export interface BillPayment {
  discount: string;
  discountReason: string | null;
  total: string;
  paidAt: string;
  recordedBy: string;
}

export interface Bill {
  id: string;
  orderNumber: number;
  status: OrderStatus;
  payable: boolean;
  table: { number: number; label: string | null };
  items: { name: string; quantity: number; unitPrice: string; lineTotal: string }[];
  subtotal: string;
  createdAt: string;
  payment: BillPayment | null;
}

/** The only values the browser may send: the server decides the total, the actor and the time. */
export interface PaymentInput {
  discount?: string;
  discountReason?: string;
}

const MONEY = /^\d{1,8}\.\d{2}$/;
const unexpected = () => new ApiError('Unexpected response from the server.', null);

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw unexpected();
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== 'string') throw unexpected();
  return value;
}
const nullableText = (value: unknown): string | null => (value === null ? null : text(value));
function whole(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw unexpected();
  return value;
}
function money(value: unknown): string {
  if (typeof value !== 'string' || !MONEY.test(value)) throw unexpected();
  return value;
}
function list<T>(value: unknown, parse: (entry: Record<string, unknown>) => T): T[] {
  if (!Array.isArray(value)) throw unexpected();
  return value.map((entry: unknown) => parse(record(entry)));
}
function table(value: unknown): BillingOrder['table'] {
  const { number, label } = record(value);
  return { number: whole(number), label: nullableText(label) };
}

function parseOrder(value: Record<string, unknown>): BillingOrder {
  const { id, orderNumber, table: rawTable, itemCount, subtotal, servedAt, payment } = value;
  const paid = payment === null ? null : record(payment);
  return {
    id: text(id),
    orderNumber: whole(orderNumber),
    table: table(rawTable),
    itemCount: whole(itemCount),
    subtotal: money(subtotal),
    servedAt: nullableText(servedAt),
    payment: paid === null ? null : parseAmounts(paid),
  };
}

function parseAmounts({ discount, total, paidAt }: Record<string, unknown>) {
  return { discount: money(discount), total: money(total), paidAt: text(paidAt) };
}

export function parseBill(value: unknown): Bill {
  const { id, orderNumber, status, payable, table: rawTable, items, subtotal, createdAt, payment } = record(value);
  if (!isOrderStatus(status) || typeof payable !== 'boolean') throw unexpected();
  const paid = payment === null ? null : record(payment);
  return {
    id: text(id),
    orderNumber: whole(orderNumber),
    status,
    payable,
    table: table(rawTable),
    items: list(items, ({ name, quantity, unitPrice, lineTotal }) => ({
      name: text(name),
      quantity: whole(quantity),
      unitPrice: money(unitPrice),
      lineTotal: money(lineTotal),
    })),
    subtotal: money(subtotal),
    createdAt: text(createdAt),
    payment: paid === null ? null : parsePayment(paid),
  };
}

function parsePayment(value: Record<string, unknown>): BillPayment {
  const { discountReason, recordedBy } = value;
  return { ...parseAmounts(value), discountReason: nullableText(discountReason), recordedBy: text(recordedBy) };
}

export async function fetchBillingOrders(
  payment: PaymentState,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<BillingPage> {
  const params = new URLSearchParams({ payment, ...(cursor === null ? {} : { cursor }) });
  const { orders, nextCursor } = record(await apiGet<unknown>(`/billing/orders?${params.toString()}`, { signal }));
  return { orders: list(orders, parseOrder), nextCursor: nullableText(nextCursor) };
}

export async function fetchBill(id: string, signal?: AbortSignal): Promise<Bill> {
  return parseBill(await apiGet<unknown>(`/orders/${encodeURIComponent(id)}/bill`, { signal }));
}

/** Safe to repeat: an identical retry returns the payment that was already recorded. */
export async function recordPayment(id: string, input: PaymentInput): Promise<{ bill: Bill; replayed: boolean }> {
  const { bill, replayed } = record(await apiPost<unknown>(`/orders/${encodeURIComponent(id)}/payments`, input));
  if (typeof replayed !== 'boolean') throw unexpected();
  return { bill: parseBill(bill), replayed };
}

const toCents = (value: string): bigint => {
  const [units = '0', fraction = ''] = value.split('.');
  return BigInt(units) * 100n + BigInt(fraction.padEnd(2, '0'));
};
const fromCents = (cents: bigint): string =>
  `${(cents / 100n).toString()}.${(cents % 100n).toString().padStart(2, '0')}`;

export type DiscountInput = { ok: true; discount: string; total: string } | { ok: false; error: string };

/** Immediate feedback and total preview in exact cents; the server calculates and checks again. */
export function parseDiscount(raw: string, subtotal: string): DiscountInput {
  const value = raw.trim().replace(/,/g, '');
  if (value !== '' && !/^\d{1,8}(\.\d{1,2})?$/.test(value)) {
    return { ok: false, error: 'Use an amount in rupees, for example 100 or 100.50.' };
  }
  const discount = toCents(value === '' ? '0' : value);
  const bill = toCents(subtotal);
  if (discount > bill) return { ok: false, error: 'The discount cannot be more than the bill.' };
  return { ok: true, discount: fromCents(discount), total: fromCents(bill - discount) };
}
