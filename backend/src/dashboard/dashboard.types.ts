import type { OwnerOrderView } from '../orders/order-views.types.js';
import type { AverageMetric, CountMetric, MoneyMetric } from './dashboard-math.js';
import type { PeriodKey } from './dashboard-periods.js';

/** F18 Owner dashboard response (explicit allowlist; human-approved 2026-12-25). Money: "N.dd" strings. */
export const TOP_DISHES_LIMIT = 5;
export const RECENT_ORDERS_LIMIT = 5;

interface WindowView {
  from: string;
  to: string;
  start: string;
  end: string;
}

export interface OwnerDashboard {
  generatedAt: string;
  timezone: string;
  /** Current state; never filtered by the selected period. */
  operational: {
    pendingOrders: number;
    preparingOrders: number;
    readyOrders: number;
    servedUnpaidOrders: number;
    /** Ingredients currently LOW_STOCK or OUT_OF_STOCK (not archived): independent of read state. */
    lowStockIngredients: number;
    outOfStockIngredients: number;
    /** Open alerts on those ingredients that the owner has not read yet (the bell count). */
    unreadStockAlerts: number;
  };
  period: WindowView & {
    key: PeriodKey;
    complete: boolean;
    comparison: WindowView & { basis: 'FULL_PERIOD' | 'SAME_ELAPSED_TIME' };
  };
  financial: {
    /** Net amounts of payments recorded in the period (after discounts), by payment time. */
    paidSales: MoneyMetric;
    discounts: MoneyMetric;
    paidOrders: CountMetric;
    averagePaidOrderValue: AverageMetric;
    /** Non-cancelled orders created in the period, paid or not. */
    totalOrders: CountMetric;
    /** Orders cancelled in the period (by cancellation time). */
    cancelledOrders: CountMetric;
  };
  salesChart: WindowView & {
    kind: 'SEVEN_DAY_TREND' | 'SELECTED_PERIOD';
    days: { date: string; paidSales: string }[];
  };
  /** By quantity in paid orders of the period; gross = frozen item prices x quantity, before order discounts. */
  topDishes: { rank: number; name: string; quantity: number; grossSales: string }[];
  recentOrders: OwnerOrderView[];
}

/** F19: at most this many actionable orders are listed on the kitchen dashboard. */
export const KITCHEN_RECENT_LIMIT = 8;

/** F19 Kitchen dashboard (KITCHEN_STAFF only). Explicit allowlist: no prices, totals, payment state, tokens or staff. */
export interface KitchenDashboard {
  /** The single instant the snapshot and the business-day window were computed for (UTC ISO). */
  generatedAt: string;
  /** Business date (YYYY-MM-DD) in BUSINESS_TIMEZONE that readyToday covers. */
  businessDate: string;
  timeZone: string;
  counts: { pending: number; preparing: number; ready: number; readyToday: number };
  recent: KitchenRecentOrder[];
}

export interface KitchenRecentOrder {
  id: string;
  orderNumber: number;
  status: 'PENDING' | 'PREPARING';
  table: { number: number; label: string | null };
  /** Status-specific waiting start: created_at for PENDING, accepted_at for PREPARING (UTC ISO). */
  since: string;
  /** Sum of ordered item quantities. */
  itemCount: number;
}

/** F20: at most this many READY orders are listed on the waiter dashboard. */
export const WAITER_READY_LIMIT_DASHBOARD = 8;

/** F20 Waiter dashboard (WAITER only). Explicit allowlist: no prices, totals, payment state, tokens or other staff. */
export interface WaiterDashboard {
  /** The single instant the snapshot and the business-day window were computed for (UTC ISO). */
  generatedAt: string;
  businessDate: string;
  timeZone: string;
  counts: {
    /** Distinct tables with a PENDING, PREPARING or READY order (not physical occupancy). */
    activeTables: number;
    /** pending + preparing + ready, from the same snapshot. */
    activeOrders: number;
    pending: number;
    preparing: number;
    ready: number;
    /** Orders this waiter (session) marked served within the business day. */
    servedByYouToday: number;
  };
  ready: WaiterReadyOrder[];
}

export interface WaiterReadyOrder {
  id: string;
  orderNumber: number;
  table: { number: number; label: string | null };
  readyAt: string;
  /** Sum of ordered item quantities. */
  itemCount: number;
}
