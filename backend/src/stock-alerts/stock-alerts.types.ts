import type { IngredientUnit, StockStatus } from '../ingredients/quantity.js';

/** The ingredient limit (F07) also limits the number of open alerts. */
export const MAX_ALERTS = 1000;

export interface StockAlertCounts {
  activeCount: number;
  unreadCount: number;
}

export interface StockAlertView {
  id: string;
  /** Send this back when marking the alert as read; an escalation in between makes it stale. */
  version: number;
  ingredientId: string;
  ingredientName: string;
  unit: IngredientUnit;
  stockQuantity: string;
  minimumStock: string;
  stockStatus: Exclude<StockStatus, 'HEALTHY'>;
  openedAt: string;
  isRead: boolean;
}

export interface StockAlertList extends StockAlertCounts {
  alerts: StockAlertView[];
}

export interface MarkReadResult extends StockAlertCounts {
  /** Alerts this request changed from unread to read. */
  marked: number;
  /** Items left alone: already read, stale version, resolved or unknown (deliberately not distinguished). */
  ignored: number;
}
