import { ApiError, apiGet, apiPost } from '../../lib/api-client';
import { parseImageUrl } from '../images/image-url';

/** Decision D8: every kitchen list is polled every 10 seconds while the tab is visible. */
export const KITCHEN_POLL_MS = 10_000;

export type KitchenOrderStatus = 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';

/** The kitchen's active lists (F13). */
export type KitchenListStatus = 'PENDING' | 'PREPARING' | 'READY';

/** Decision D7: the kitchen view has no prices, totals, payment state or token data. */
export interface KitchenOrder {
  id: string;
  orderNumber: number;
  status: KitchenOrderStatus;
  table: { number: number; label: string | null };
  /** imageUrl (Maintenance Phase 3, D5): the dish's current published image for a thumbnail, or null. */
  items: { name: string; quantity: number; instructions: string | null; imageUrl?: string | null }[];
  createdAt: string;
  acceptedAt: string | null;
  readyAt: string | null;
}

const STATUSES: readonly KitchenOrderStatus[] = ['PENDING', 'PREPARING', 'READY', 'SERVED', 'CANCELLED'];
const invalid = (): ApiError => new ApiError('Unexpected response from the server.', null);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';

function parseItem(value: unknown): KitchenOrder['items'][number] {
  if (!isRecord(value)) throw invalid();
  const { name, quantity, instructions } = value;
  if (typeof name !== 'string' || typeof quantity !== 'number' || !isNullableString(instructions)) throw invalid();
  return { name, quantity, instructions, imageUrl: parseImageUrl(value['imageUrl']) };
}

/** Strict allowlist parser: unknown fields are dropped, wrong types are rejected. */
export function parseKitchenOrder(value: unknown): KitchenOrder {
  if (!isRecord(value)) throw invalid();
  const { id, orderNumber, status, table, items, createdAt, acceptedAt, readyAt } = value;
  if (
    typeof id !== 'string' ||
    typeof orderNumber !== 'number' ||
    typeof status !== 'string' ||
    !STATUSES.includes(status as KitchenOrderStatus) ||
    !isRecord(table) ||
    !Array.isArray(items) ||
    typeof createdAt !== 'string' ||
    !isNullableString(acceptedAt) ||
    !isNullableString(readyAt)
  ) {
    throw invalid();
  }
  const { number, label } = table;
  if (typeof number !== 'number' || !isNullableString(label)) throw invalid();
  return {
    id,
    orderNumber,
    status: status as KitchenOrderStatus,
    table: { number, label },
    items: items.map(parseItem),
    createdAt,
    acceptedAt,
    readyAt,
  };
}

export async function fetchKitchenQueue(status: KitchenListStatus, signal?: AbortSignal): Promise<KitchenOrder[]> {
  const body = await apiGet<unknown>(`/kitchen/orders?status=${status}`, { signal });
  if (!isRecord(body)) throw invalid();
  const { orders } = body;
  if (!Array.isArray(orders)) throw invalid();
  return orders.map(parseKitchenOrder);
}

export interface KitchenTransition {
  order: KitchenOrder;
  replayed: boolean;
}

/** No body: the server decides everything (quantities, actor, time). */
async function transition(orderId: string, action: 'start-preparing' | 'mark-ready'): Promise<KitchenTransition> {
  const body = await apiPost<unknown>(`/orders/${encodeURIComponent(orderId)}/${action}`);
  if (!isRecord(body)) throw invalid();
  const { order, replayed } = body;
  if (typeof replayed !== 'boolean') throw invalid();
  return { order: parseKitchenOrder(order), replayed };
}

/** PENDING -> PREPARING; stock is deducted by the server. */
export const startPreparing = (orderId: string) => transition(orderId, 'start-preparing');
/** PREPARING -> READY (F13); no stock change. */
export const markReady = (orderId: string) => transition(orderId, 'mark-ready');

export function kitchenTableName(table: KitchenOrder['table']): string {
  return table.label === null ? `Table ${String(table.number)}` : `Table ${String(table.number)} · ${table.label}`;
}

/** "Just now", "12 min", "1 h 5 min" since the given moment. */
export function waitingText(since: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${String(minutes)} min`;
  const rest = minutes % 60;
  return `${String(Math.floor(minutes / 60))} h${rest === 0 ? '' : ` ${String(rest)} min`}`;
}
