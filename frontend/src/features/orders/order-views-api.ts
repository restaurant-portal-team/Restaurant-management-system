import { ApiError, apiGet, apiPost } from '../../lib/api-client';
import { isOrderStatus, type OrderStatus } from './order-status';

/** F15 staff order views. The server decides what each role may see; these parsers keep only the expected fields. */
export interface OrderTableRef {
  number: number;
  label: string | null;
}

export interface StaffOrder {
  id: string;
  orderNumber: number;
  status: OrderStatus;
  table: OrderTableRef;
  items: { name: string; quantity: number; instructions: string | null }[];
  createdAt: string;
  acceptedAt: string | null;
  readyAt: string | null;
  servedAt: string | null;
  cancelledAt: string | null;
  servedByMe: boolean;
}

export interface OwnerOrder {
  id: string;
  orderNumber: number;
  status: OrderStatus;
  paymentStatus: 'UNPAID' | 'PAID';
  table: OrderTableRef;
  itemCount: number;
  /** Canonical "N.dd". */
  subtotal: string;
  createdAt: string;
}

export interface OwnerOrderDetail extends OwnerOrder {
  items: { name: string; quantity: number; unitPrice: string; lineTotal: string; instructions: string | null }[];
  timeline: { status: OrderStatus; at: string; by: string | null }[];
  cancelReason: string | null;
}

export interface OrderPage<T> {
  orders: T[];
  nextCursor: string | null;
}

export interface OwnerOrderFilters {
  status?: OrderStatus;
  orderNumber?: string;
}

const MONEY = /^\d{1,8}\.\d{2}$/;
const unexpected = () => new ApiError('Unexpected response from the server.', null);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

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
function orderStatus(value: unknown): OrderStatus {
  if (!isOrderStatus(value)) throw unexpected();
  return value;
}
function list<T>(value: unknown, parse: (entry: Record<string, unknown>) => T): T[] {
  if (!Array.isArray(value)) throw unexpected();
  return value.map((entry: unknown) => {
    if (!isRecord(entry)) throw unexpected();
    return parse(entry);
  });
}
function table(value: unknown): OrderTableRef {
  if (!isRecord(value)) throw unexpected();
  const { number, label } = value;
  return { number: whole(number), label: nullableText(label) };
}

export function parseStaffOrder(value: Record<string, unknown>): StaffOrder {
  const { id, orderNumber, status, table: rawTable, items, createdAt } = value;
  const { acceptedAt, readyAt, servedAt, cancelledAt, servedByMe } = value;
  return {
    id: text(id),
    orderNumber: whole(orderNumber),
    status: orderStatus(status),
    table: table(rawTable),
    items: list(items, ({ name, quantity, instructions }) => ({
      name: text(name),
      quantity: whole(quantity),
      instructions: nullableText(instructions),
    })),
    createdAt: text(createdAt),
    acceptedAt: nullableText(acceptedAt),
    readyAt: nullableText(readyAt),
    servedAt: nullableText(servedAt),
    cancelledAt: nullableText(cancelledAt),
    servedByMe: servedByMe === true,
  };
}

function parseOwnerOrder(value: Record<string, unknown>): OwnerOrder {
  const { id, orderNumber, status, paymentStatus, table: rawTable, itemCount, subtotal, createdAt } = value;
  if (paymentStatus !== 'UNPAID' && paymentStatus !== 'PAID') throw unexpected();
  return {
    id: text(id),
    orderNumber: whole(orderNumber),
    status: orderStatus(status),
    paymentStatus,
    table: table(rawTable),
    itemCount: whole(itemCount),
    subtotal: money(subtotal),
    createdAt: text(createdAt),
  };
}

async function fetchPage<T>(
  params: Record<string, string>,
  parse: (entry: Record<string, unknown>) => T,
  signal?: AbortSignal,
): Promise<OrderPage<T>> {
  const query = new URLSearchParams(params).toString();
  const body = await apiGet<unknown>(`/orders${query === '' ? '' : `?${query}`}`, { signal });
  if (!isRecord(body)) throw unexpected();
  const { orders, nextCursor } = body;
  return { orders: list(orders, parse), nextCursor: nullableText(nextCursor) };
}

export function fetchStaffOrders(
  view: 'active' | 'history',
  cursor: string | null,
  signal?: AbortSignal,
): Promise<OrderPage<StaffOrder>> {
  return fetchPage({ view, ...(cursor === null ? {} : { cursor }) }, parseStaffOrder, signal);
}

export function fetchOwnerOrders(
  filters: OwnerOrderFilters,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<OrderPage<OwnerOrder>> {
  return fetchPage({ ...filters, ...(cursor === null ? {} : { cursor }) }, parseOwnerOrder, signal);
}

export async function fetchOrderDetail(id: string, signal?: AbortSignal): Promise<OwnerOrderDetail> {
  return parseOwnerOrderDetail(await apiGet<unknown>(`/orders/${encodeURIComponent(id)}`, { signal }));
}

export interface CancelOrderResult {
  order: OwnerOrderDetail;
  replayed: boolean;
}

/** F21: owner cancels a PENDING order. The server checks the role, the state and the reason again. */
export async function cancelOrder(id: string, reason: string): Promise<CancelOrderResult> {
  const body = await apiPost<unknown>(`/orders/${encodeURIComponent(id)}/cancel`, { reason });
  if (!isRecord(body)) throw unexpected();
  const { order, replayed } = body;
  if (typeof replayed !== 'boolean') throw unexpected();
  return { order: parseOwnerOrderDetail(order), replayed };
}

function parseOwnerOrderDetail(body: unknown): OwnerOrderDetail {
  if (!isRecord(body)) throw unexpected();
  const { items, timeline, cancelReason } = body;
  return {
    ...parseOwnerOrder(body),
    items: list(items, ({ name, quantity, unitPrice, lineTotal, instructions }) => ({
      name: text(name),
      quantity: whole(quantity),
      unitPrice: money(unitPrice),
      lineTotal: money(lineTotal),
      instructions: nullableText(instructions),
    })),
    timeline: list(timeline, ({ status, at, by }) => ({
      status: orderStatus(status),
      at: text(at),
      by: nullableText(by),
    })),
    cancelReason: nullableText(cancelReason),
  };
}
