import { ApiError, apiGet } from '../../lib/api-client';

/**
 * F20 Waiter dashboard (WAITER only). The server computes every figure, the business day and the personal served count
 * (from the session, never from the browser); instants arrive as UTC ISO strings and are only formatted here. The
 * response is checked field by field; anything unexpected is refused, so a broken answer is never shown as numbers.
 */
export interface WaiterReadyOrder {
  id: string;
  orderNumber: number;
  table: { number: number; label: string | null };
  readyAt: string;
  /** Sum of ordered item quantities. */
  itemCount: number;
}

export interface WaiterDashboardCounts {
  /** Tables with at least one pending, preparing or ready order (not physical occupancy). */
  activeTables: number;
  activeOrders: number;
  pending: number;
  preparing: number;
  ready: number;
  servedByYouToday: number;
}

export interface WaiterDashboard {
  generatedAt: string;
  businessDate: string;
  timeZone: string;
  counts: WaiterDashboardCounts;
  ready: WaiterReadyOrder[];
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Exactly the server's Date.toISOString() form: UTC with milliseconds and a Z suffix (no offsets, no local times). */
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** The server lists at most this many READY orders. */
export const WAITER_DASHBOARD_READY_LIMIT = 8;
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

function readyOrder(value: unknown): WaiterReadyOrder {
  const { id, orderNumber, table, readyAt, itemCount } = record(value);
  const { number, label } = record(table);
  if (typeof id !== 'string' || !UUID.test(id)) throw unexpected();
  if (label !== null && typeof label !== 'string') throw unexpected();
  return { id, orderNumber: count(orderNumber), table: { number: count(number), label }, readyAt: instant(readyAt), itemCount: count(itemCount) };
}

export function parseWaiterDashboard(value: unknown): WaiterDashboard {
  const { generatedAt, businessDate, timeZone, counts, ready } = record(value);
  const { activeTables, activeOrders, pending, preparing, ready: readyCount, servedByYouToday } = record(counts);
  if (typeof businessDate !== 'string' || !DATE.test(businessDate)) throw unexpected();
  if (typeof timeZone !== 'string' || timeZone.length === 0) throw unexpected();
  if (!Array.isArray(ready) || ready.length > WAITER_DASHBOARD_READY_LIMIT) throw unexpected();
  const parsed: WaiterDashboardCounts = {
    activeTables: count(activeTables),
    activeOrders: count(activeOrders),
    pending: count(pending),
    preparing: count(preparing),
    ready: count(readyCount),
    servedByYouToday: count(servedByYouToday),
  };
  // One snapshot: the server guarantees this, so anything else is a broken answer.
  if (parsed.activeOrders !== parsed.pending + parsed.preparing + parsed.ready) throw unexpected();
  if (parsed.activeTables > parsed.activeOrders) throw unexpected();
  return { generatedAt: instant(generatedAt), businessDate, timeZone, counts: parsed, ready: ready.map(readyOrder) };
}

export async function fetchWaiterDashboard(signal?: AbortSignal): Promise<WaiterDashboard> {
  return parseWaiterDashboard(await apiGet<unknown>('/dashboard/waiter', { signal }));
}
