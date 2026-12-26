import { ApiError, apiGet, apiPost } from '../../lib/api-client';
import { orderErrorMessage } from '../kitchen/kitchen-shared';
import type { StockStatus } from '../ingredients/ingredients-api';
import type { IngredientUnit } from '../ingredients/quantity-input';

/** F17 low-stock alerts (OWNER only). Quantities are canonical "N.ddd" strings in the base unit. */
export interface StockAlertCounts {
  activeCount: number;
  unreadCount: number;
}

export interface StockAlert {
  id: string;
  /** Rises when the alert escalates, so marking an outdated version as read has no effect on the server. */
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
  alerts: StockAlert[];
}

const DECIMAL = /^\d+\.\d{3}$/;
const UNITS: readonly unknown[] = ['G', 'ML', 'PCS'];
const unexpected = () => new ApiError('Unexpected response from the server.', null);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw unexpected();
  return value as Record<string, unknown>;
}

function parseCounts(value: unknown): StockAlertCounts {
  const { activeCount, unreadCount } = record(value);
  if (!isCount(activeCount) || !isCount(unreadCount)) throw unexpected();
  return { activeCount, unreadCount };
}

function parseAlert(value: unknown): StockAlert {
  const {
    id,
    version,
    ingredientId,
    ingredientName,
    unit,
    stockQuantity,
    minimumStock,
    stockStatus,
    openedAt,
    isRead,
  } = record(value);
  if (
    typeof id !== 'string' ||
    !isCount(version) ||
    typeof ingredientId !== 'string' ||
    typeof ingredientName !== 'string' ||
    !UNITS.includes(unit) ||
    typeof stockQuantity !== 'string' ||
    !DECIMAL.test(stockQuantity) ||
    typeof minimumStock !== 'string' ||
    !DECIMAL.test(minimumStock) ||
    (stockStatus !== 'LOW_STOCK' && stockStatus !== 'OUT_OF_STOCK') ||
    typeof openedAt !== 'string' ||
    Number.isNaN(Date.parse(openedAt)) ||
    typeof isRead !== 'boolean'
  ) {
    throw unexpected();
  }
  return {
    id,
    version,
    ingredientId,
    ingredientName,
    unit: unit as IngredientUnit,
    stockQuantity,
    minimumStock,
    stockStatus,
    openedAt,
    isRead,
  };
}

export async function fetchStockAlerts(signal?: AbortSignal): Promise<StockAlertList> {
  const body = record(await apiGet<unknown>('/inventory/low-stock', { signal }));
  const { alerts } = body;
  if (!Array.isArray(alerts)) throw unexpected();
  return { ...parseCounts(body), alerts: alerts.map(parseAlert) };
}

export async function fetchStockAlertCounts(signal?: AbortSignal): Promise<StockAlertCounts> {
  return parseCounts(await apiGet<unknown>('/inventory/low-stock/count', { signal }));
}

export type SeenAlert = Pick<StockAlert, 'id' | 'version'>;

/** Marks exactly the versions the owner has seen. Reading never resolves an alert. */
export async function markAlertsRead(alerts: SeenAlert[]): Promise<StockAlertCounts> {
  const body = { alerts: alerts.map(({ id, version }) => ({ id, version })) };
  return parseCounts(await apiPost<unknown>('/inventory/low-stock/read', body));
}

export const alertErrorMessage = (error: unknown): string =>
  orderErrorMessage(error, 'Please try again.', 'Your account can no longer see stock alerts.');
