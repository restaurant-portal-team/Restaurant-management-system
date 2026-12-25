import { ApiError, apiGet, apiPost } from '../../lib/api-client';
import { parseImageUrl } from '../images/image-url';

/** Decision D6: the ready list is polled every 10 seconds while the tab is visible. */
export const WAITER_POLL_MS = 10_000;

/** Operational fields only: no prices, payment, stock, tokens or staff identity. */
export interface WaiterOrder {
  id: string;
  orderNumber: number;
  status: 'READY' | 'SERVED';
  table: { number: number; label: string | null };
  /** imageUrl (Maintenance Phase 3, D5): the dish's current published image for a thumbnail, or null. */
  items: { name: string; quantity: number; instructions: string | null; imageUrl?: string | null }[];
  readyAt: string;
}

export interface ReadyOrders {
  orders: WaiterOrder[];
  /** More READY orders exist than the server returned. */
  hasMore: boolean;
}

const invalid = (): ApiError => new ApiError('Unexpected response from the server.', null);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';

function parseItem(value: unknown): WaiterOrder['items'][number] {
  if (!isRecord(value)) throw invalid();
  const { name, quantity, instructions } = value;
  if (typeof name !== 'string' || typeof quantity !== 'number' || !isNullableString(instructions)) throw invalid();
  return { name, quantity, instructions, imageUrl: parseImageUrl(value['imageUrl']) };
}

/** Strict allowlist parser: unknown fields are dropped, wrong types are rejected. */
export function parseWaiterOrder(value: unknown): WaiterOrder {
  if (!isRecord(value)) throw invalid();
  const { id, orderNumber, status, table, items, readyAt } = value;
  if (
    typeof id !== 'string' ||
    typeof orderNumber !== 'number' ||
    (status !== 'READY' && status !== 'SERVED') ||
    !isRecord(table) ||
    !Array.isArray(items) ||
    typeof readyAt !== 'string'
  ) {
    throw invalid();
  }
  const { number, label } = table;
  if (typeof number !== 'number' || !isNullableString(label)) throw invalid();
  return { id, orderNumber, status, table: { number, label }, items: items.map(parseItem), readyAt };
}

export async function fetchReadyOrders(signal?: AbortSignal): Promise<ReadyOrders> {
  const body = await apiGet<unknown>('/waiter/ready-orders', { signal });
  if (!isRecord(body)) throw invalid();
  const { orders, hasMore } = body;
  if (!Array.isArray(orders) || typeof hasMore !== 'boolean') throw invalid();
  return { orders: orders.map(parseWaiterOrder), hasMore };
}

/** READY -> SERVED. No body: the server decides the actor and the time. A retry by the same waiter is safe. */
export async function markServed(orderId: string): Promise<{ order: WaiterOrder; replayed: boolean }> {
  const body = await apiPost<unknown>(`/orders/${encodeURIComponent(orderId)}/mark-served`);
  if (!isRecord(body)) throw invalid();
  const { order, replayed } = body;
  if (typeof replayed !== 'boolean') throw invalid();
  return { order: parseWaiterOrder(order), replayed };
}

/**
 * True when the request may or may not have been applied: no answer, an unreadable answer or an unexpected server
 * error. 4xx and 503 are definite: the server says the order was not changed by this request.
 */
export function isUnknownOutcome(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  const { status } = error;
  return status === null || status < 400 || (status >= 500 && status !== 503);
}
