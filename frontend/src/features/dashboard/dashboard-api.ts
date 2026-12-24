import { ApiError, apiGet } from '../../lib/api-client';
import { isOrderStatus, type OrderStatus } from '../orders/order-status';

/**
 * F18 Owner dashboard (OWNER only). Every figure is computed by the server; money arrives as exact "N.dd" strings and
 * is only formatted here, never recalculated. The response is checked field by field and anything unexpected is
 * refused, so a broken answer can never be shown as real numbers.
 */
export const PERIOD_OPTIONS = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'last7', label: 'Last 7 days' },
  { key: 'last30', label: 'Last 30 days' },
  { key: 'thisMonth', label: 'This month' },
  { key: 'previousMonth', label: 'Previous month' },
  { key: 'custom', label: 'Custom range' },
] as const;
export type PeriodKey = (typeof PERIOD_OPTIONS)[number]['key'];
export const MAX_CUSTOM_DAYS = 92;

export type DashboardQuery = { period: Exclude<PeriodKey, 'custom'> } | { period: 'custom'; from: string; to: string };

export interface Metric<T> {
  current: T;
  previous: T;
  /** One decimal ("12.5", "-3.0"); null when there is nothing to compare with. */
  changePercent: string | null;
}

export interface ReportWindow {
  from: string;
  to: string;
  start: string;
  end: string;
}

export interface DashboardOrder {
  id: string;
  orderNumber: number;
  status: OrderStatus;
  paymentStatus: 'UNPAID' | 'PAID';
  table: { number: number; label: string | null };
  itemCount: number;
  subtotal: string;
  createdAt: string;
}

export interface OwnerDashboard {
  generatedAt: string;
  timezone: string;
  operational: {
    pendingOrders: number;
    preparingOrders: number;
    readyOrders: number;
    servedUnpaidOrders: number;
    lowStockIngredients: number;
    outOfStockIngredients: number;
    unreadStockAlerts: number;
  };
  period: ReportWindow & {
    key: PeriodKey;
    complete: boolean;
    comparison: ReportWindow & { basis: 'FULL_PERIOD' | 'SAME_ELAPSED_TIME' };
  };
  financial: {
    paidSales: Metric<string>;
    discounts: Metric<string>;
    paidOrders: Metric<number>;
    averagePaidOrderValue: Metric<string | null>;
    totalOrders: Metric<number>;
    cancelledOrders: Metric<number>;
  };
  salesChart: ReportWindow & {
    kind: 'SEVEN_DAY_TREND' | 'SELECTED_PERIOD';
    days: { date: string; paidSales: string }[];
  };
  topDishes: { rank: number; name: string; quantity: number; grossSales: string }[];
  recentOrders: DashboardOrder[];
}

const MONEY = /^\d{1,15}\.\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CHANGE = /^-?\d+\.\d$/;
const unexpected = () => new ApiError('Unexpected response from the server.', null);

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw unexpected();
  return value as Record<string, unknown>;
}
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw unexpected();
  return value;
}
function money(value: unknown): string {
  if (typeof value !== 'string' || !MONEY.test(value)) throw unexpected();
  return value;
}
function text(value: unknown): string {
  if (typeof value !== 'string') throw unexpected();
  return value;
}
function instant(value: unknown): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw unexpected();
  return value;
}
function date(value: unknown): string {
  if (typeof value !== 'string' || !DATE.test(value)) throw unexpected();
  return value;
}
function change(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !CHANGE.test(value)) throw unexpected();
  return value;
}
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (!(allowed as readonly unknown[]).includes(value)) throw unexpected();
  return value as T;
}
function list<T>(value: unknown, parse: (entry: Record<string, unknown>) => T): T[] {
  if (!Array.isArray(value)) throw unexpected();
  return value.map((entry: unknown) => parse(record(entry)));
}

function metric<T>(value: unknown, parse: (v: unknown) => T): Metric<T> {
  const { current, previous, changePercent } = record(value);
  return { current: parse(current), previous: parse(previous), changePercent: change(changePercent) };
}

function reportWindow(value: Record<string, unknown>): ReportWindow {
  const { from, to, start, end } = value;
  return { from: date(from), to: date(to), start: instant(start), end: instant(end) };
}

function order(value: Record<string, unknown>): DashboardOrder {
  const { id, orderNumber, status, paymentStatus, table: rawTable, itemCount, subtotal, createdAt } = value;
  if (!isOrderStatus(status)) throw unexpected();
  const { number, label } = record(rawTable);
  return {
    id: text(id),
    orderNumber: count(orderNumber),
    status,
    paymentStatus: oneOf(paymentStatus, ['UNPAID', 'PAID'] as const),
    table: { number: count(number), label: label === null ? null : text(label) },
    itemCount: count(itemCount),
    subtotal: money(subtotal),
    createdAt: instant(createdAt),
  };
}

const PERIOD_KEYS = PERIOD_OPTIONS.map((option) => option.key);

function operational(value: unknown): OwnerDashboard['operational'] {
  const o = record(value);
  const { pendingOrders, preparingOrders, readyOrders, servedUnpaidOrders } = o;
  const { lowStockIngredients, outOfStockIngredients, unreadStockAlerts } = o;
  return {
    pendingOrders: count(pendingOrders),
    preparingOrders: count(preparingOrders),
    readyOrders: count(readyOrders),
    servedUnpaidOrders: count(servedUnpaidOrders),
    lowStockIngredients: count(lowStockIngredients),
    outOfStockIngredients: count(outOfStockIngredients),
    unreadStockAlerts: count(unreadStockAlerts),
  };
}

function period(value: unknown): OwnerDashboard['period'] {
  const p = record(value);
  const { key, complete, comparison } = p;
  if (typeof complete !== 'boolean') throw unexpected();
  const c = record(comparison);
  return {
    key: oneOf(key, PERIOD_KEYS),
    ...reportWindow(p),
    complete,
    comparison: { ...reportWindow(c), basis: oneOf(c['basis'], ['FULL_PERIOD', 'SAME_ELAPSED_TIME'] as const) },
  };
}

function financial(value: unknown): OwnerDashboard['financial'] {
  const { paidSales, discounts, paidOrders, averagePaidOrderValue, totalOrders, cancelledOrders } = record(value);
  return {
    paidSales: metric(paidSales, money),
    discounts: metric(discounts, money),
    paidOrders: metric(paidOrders, count),
    averagePaidOrderValue: metric(averagePaidOrderValue, (v) => (v === null ? null : money(v))),
    totalOrders: metric(totalOrders, count),
    cancelledOrders: metric(cancelledOrders, count),
  };
}

function salesChart(value: unknown): OwnerDashboard['salesChart'] {
  const c = record(value);
  const { kind, days } = c;
  return {
    kind: oneOf(kind, ['SEVEN_DAY_TREND', 'SELECTED_PERIOD'] as const),
    ...reportWindow(c),
    days: list(days, (d) => {
      const { date: day, paidSales } = d;
      return { date: date(day), paidSales: money(paidSales) };
    }),
  };
}

export function parseOwnerDashboard(body: unknown): OwnerDashboard {
  const root = record(body);
  const { generatedAt, timezone, topDishes, recentOrders } = root;
  return {
    generatedAt: instant(generatedAt),
    timezone: text(timezone),
    operational: operational(root['operational']),
    period: period(root['period']),
    financial: financial(root['financial']),
    salesChart: salesChart(root['salesChart']),
    topDishes: list(topDishes, (d) => {
      const { rank, name, quantity, grossSales } = d;
      return { rank: count(rank), name: text(name), quantity: count(quantity), grossSales: money(grossSales) };
    }),
    recentOrders: list(recentOrders, order),
  };
}

export function dashboardPath(query: DashboardQuery): string {
  const params = new URLSearchParams({ period: query.period });
  if (query.period === 'custom') {
    params.set('from', query.from);
    params.set('to', query.to);
  }
  return `/dashboard/owner?${params.toString()}`;
}

export async function fetchOwnerDashboard(query: DashboardQuery, signal?: AbortSignal): Promise<OwnerDashboard> {
  return parseOwnerDashboard(await apiGet<unknown>(dashboardPath(query), { signal }));
}

/** Client-side check of a custom range, for immediate feedback only; the server validates again. */
export function customRangeError(from: string, to: string, today: string): string | null {
  if (!DATE.test(from) || !DATE.test(to)) return 'Choose a start and an end date.';
  if (from > to) return 'The start date must not be after the end date.';
  if (to > today) return 'The end date cannot be in the future.';
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  if (days > MAX_CUSTOM_DAYS) return `A custom range can cover at most ${String(MAX_CUSTOM_DAYS)} days.`;
  return null;
}
