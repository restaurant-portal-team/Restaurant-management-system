import { ApiError, apiGet, apiPost } from '../../lib/api-client';

/** Decision D8: the kitchen queue is polled every 10 seconds while the tab is visible. */
export const KITCHEN_POLL_MS = 10_000;

export type KitchenOrderStatus = 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';

/** Decision D7: the kitchen view has no prices, totals, payment state or token data. */
export interface KitchenOrder {
  id: string;
  orderNumber: number;
  status: KitchenOrderStatus;
  table: { number: number; label: string | null };
  items: { name: string; quantity: number; instructions: string | null }[];
  createdAt: string;
  acceptedAt: string | null;
}

const STATUSES: readonly KitchenOrderStatus[] = ['PENDING', 'PREPARING', 'READY', 'SERVED', 'CANCELLED'];
const invalid = (): ApiError => new ApiError('Unexpected response from the server.', null);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';

function parseItem(value: unknown): KitchenOrder['items'][number] {
  if (!isRecord(value)) throw invalid();
  const { name, quantity, instructions } = value;
  if (typeof name !== 'string' || typeof quantity !== 'number' || !isNullableString(instructions)) throw invalid();
  return { name, quantity, instructions };
}

/** Strict allowlist parser: unknown fields are dropped, wrong types are rejected. */
export function parseKitchenOrder(value: unknown): KitchenOrder {
  if (!isRecord(value)) throw invalid();
  const { id, orderNumber, status, table, items, createdAt, acceptedAt } = value;
  if (
    typeof id !== 'string' ||
    typeof orderNumber !== 'number' ||
    typeof status !== 'string' ||
    !STATUSES.includes(status as KitchenOrderStatus) ||
    !isRecord(table) ||
    !Array.isArray(items) ||
    typeof createdAt !== 'string' ||
    !isNullableString(acceptedAt)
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
  };
}

export async function fetchKitchenQueue(signal?: AbortSignal): Promise<KitchenOrder[]> {
  const body = await apiGet<unknown>('/kitchen/orders', { signal });
  if (!isRecord(body)) throw invalid();
  const { orders } = body;
  if (!Array.isArray(orders)) throw invalid();
  return orders.map(parseKitchenOrder);
}

/** PENDING -> PREPARING. No body: the server decides everything (quantities, actor, time). */
export async function startPreparing(orderId: string): Promise<{ order: KitchenOrder; replayed: boolean }> {
  const body = await apiPost<unknown>(`/orders/${encodeURIComponent(orderId)}/start-preparing`);
  if (!isRecord(body)) throw invalid();
  const { order, replayed } = body;
  if (typeof replayed !== 'boolean') throw invalid();
  return { order: parseKitchenOrder(order), replayed };
}

export function kitchenTableName(table: KitchenOrder['table']): string {
  return table.label === null ? `Table ${String(table.number)}` : `Table ${String(table.number)} · ${table.label}`;
}

/** "Just now", "12 min", "1 h 5 min" since the order was placed. */
export function waitingText(createdAt: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(createdAt)) / 60_000));
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${String(minutes)} min`;
  const rest = minutes % 60;
  return `${String(Math.floor(minutes / 60))} h${rest === 0 ? '' : ` ${String(rest)} min`}`;
}
