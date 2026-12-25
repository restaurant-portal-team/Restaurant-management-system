import { ApiError, apiGet } from '../../lib/api-client';

/**
 * F19 Kitchen dashboard (KITCHEN_STAFF only). The server computes every figure and the business day; instants arrive
 * as UTC ISO strings and are only formatted here (one conversion, in the browser). The response is checked field by
 * field; anything unexpected is refused, so a broken answer is never shown as real numbers.
 */
export interface KitchenRecentOrder {
  id: string;
  orderNumber: number;
  status: 'PENDING' | 'PREPARING';
  table: { number: number; label: string | null };
  /** Waiting start for the current status: created for PENDING, accepted for PREPARING. */
  since: string;
  /** Sum of ordered item quantities. */
  itemCount: number;
}

export interface KitchenDashboard {
  generatedAt: string;
  businessDate: string;
  timeZone: string;
  counts: { pending: number; preparing: number; ready: number; readyToday: number };
  recent: KitchenRecentOrder[];
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Exactly the server's Date.toISOString() form: UTC with milliseconds and a Z suffix (no offsets, no local times). */
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** The server lists at most this many actionable orders. */
export const KITCHEN_RECENT_LIMIT = 8;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const unexpected = () => new ApiError('Unexpected response from the server.', null);

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw unexpected();
  return value as Record<string, unknown>;
}
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw unexpected();
  return value;
}
function instant(value: unknown): string {
  if (typeof value !== 'string' || !UTC_INSTANT.test(value) || Number.isNaN(Date.parse(value))) throw unexpected();
  return value;
}

function recentOrder(value: unknown): KitchenRecentOrder {
  const { id, orderNumber, status, table, since, itemCount } = record(value);
  const { number, label } = record(table);
  if (typeof id !== 'string' || !UUID.test(id)) throw unexpected();
  if (status !== 'PENDING' && status !== 'PREPARING') throw unexpected();
  if (label !== null && typeof label !== 'string') throw unexpected();
  return { id, orderNumber: count(orderNumber), status, table: { number: count(number), label }, since: instant(since), itemCount: count(itemCount) };
}

export function parseKitchenDashboard(value: unknown): KitchenDashboard {
  const { generatedAt, businessDate, timeZone, counts, recent } = record(value);
  const { pending, preparing, ready, readyToday } = record(counts);
  if (typeof businessDate !== 'string' || !DATE.test(businessDate)) throw unexpected();
  if (typeof timeZone !== 'string' || timeZone.length === 0) throw unexpected();
  if (!Array.isArray(recent) || recent.length > KITCHEN_RECENT_LIMIT) throw unexpected();
  return {
    generatedAt: instant(generatedAt),
    businessDate,
    timeZone,
    counts: { pending: count(pending), preparing: count(preparing), ready: count(ready), readyToday: count(readyToday) },
    recent: recent.map(recentOrder),
  };
}

export async function fetchKitchenDashboard(signal?: AbortSignal): Promise<KitchenDashboard> {
  return parseKitchenDashboard(await apiGet<unknown>('/dashboard/kitchen', { signal }));
}
