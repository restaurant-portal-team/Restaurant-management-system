import { ApiError, apiGet, apiPost } from '../../lib/api-client';
import type { StockStatus } from '../ingredients/ingredients-api';
import type { IngredientUnit } from '../ingredients/quantity-input';

export type AdjustmentType = 'STOCK_IN' | 'WASTE' | 'ADJUSTMENT';
export type MovementType = 'INITIAL_STOCK' | 'STOCK_IN' | 'STOCK_OUT' | 'ADJUSTMENT' | 'WASTE';

/** One inventory movement. ingredientName and actor name are CURRENT names (no historical snapshots). */
export interface Movement {
  id: string;
  ingredientId: string;
  ingredientName: string;
  unit: IngredientUnit;
  type: MovementType;
  /** Signed canonical decimal ("12.000" or "-12.000"). */
  quantityDelta: string;
  /** Stock right after this movement (historical). */
  balanceAfter: string;
  reason: string | null;
  orderId: string | null;
  actor: { id: string; fullName: string };
  createdAt: string;
}

export interface StockSummary {
  id: string;
  name: string;
  unit: IngredientUnit;
  stockQuantity: string;
  minimumStock: string;
  stockStatus: StockStatus;
  isArchived: boolean;
  /** Opaque decimal string - never converted to a JavaScript number. */
  stockVersion: string;
}

export interface MovementPage {
  movements: Movement[];
  nextCursor: string | null;
  ingredient: StockSummary | null;
}

export interface AdjustmentPayload {
  ingredientId: string;
  type: AdjustmentType;
  quantity?: string;
  countedStock?: string;
  expectedStock: string;
  expectedStockVersion: string;
  reason?: string;
}

export interface AdjustmentResult {
  replayed: boolean;
  movement: Movement;
  /** Current ingredient state (may differ from movement.balanceAfter). */
  ingredient: StockSummary;
}

const UNITS: readonly string[] = ['G', 'ML', 'PCS'];
const TYPES: readonly string[] = ['INITIAL_STOCK', 'STOCK_IN', 'STOCK_OUT', 'ADJUSTMENT', 'WASTE'];
const STATUSES: readonly string[] = ['HEALTHY', 'LOW_STOCK', 'OUT_OF_STOCK'];
const DECIMAL = /^\d+\.\d{3}$/;
const SIGNED = /^-?\d+\.\d{3}$/;
const unexpected = () => new ApiError('Unexpected response from the server.', null);
const nullableString = (v: unknown): v is string | null => v === null || typeof v === 'string';

function parseMovement(value: unknown): Movement {
  if (typeof value !== 'object' || value === null) throw unexpected();
  const {
    id,
    ingredientId,
    ingredientName,
    unit,
    type,
    quantityDelta,
    balanceAfter,
    reason,
    orderId,
    actor,
    createdAt,
  } = value as Record<string, unknown>;
  const { id: actorId, fullName } = (typeof actor === 'object' && actor !== null ? actor : {}) as Record<
    string,
    unknown
  >;
  if (
    typeof id !== 'string' ||
    typeof ingredientId !== 'string' ||
    typeof ingredientName !== 'string' ||
    typeof unit !== 'string' ||
    !UNITS.includes(unit) ||
    typeof type !== 'string' ||
    !TYPES.includes(type) ||
    typeof quantityDelta !== 'string' ||
    !SIGNED.test(quantityDelta) ||
    typeof balanceAfter !== 'string' ||
    !DECIMAL.test(balanceAfter) ||
    !nullableString(reason) ||
    !nullableString(orderId) ||
    typeof actorId !== 'string' ||
    typeof fullName !== 'string' ||
    typeof createdAt !== 'string'
  ) {
    throw unexpected();
  }
  return {
    id,
    ingredientId,
    ingredientName,
    unit: unit as IngredientUnit,
    type: type as MovementType,
    quantityDelta,
    balanceAfter,
    reason,
    orderId,
    actor: { id: actorId, fullName },
    createdAt,
  };
}

function parseSummary(value: unknown): StockSummary {
  if (typeof value !== 'object' || value === null) throw unexpected();
  const { id, name, unit, stockQuantity, minimumStock, stockStatus, isArchived, stockVersion } = value as Record<
    string,
    unknown
  >;
  if (
    typeof id !== 'string' ||
    typeof name !== 'string' ||
    typeof unit !== 'string' ||
    !UNITS.includes(unit) ||
    typeof stockQuantity !== 'string' ||
    !DECIMAL.test(stockQuantity) ||
    typeof minimumStock !== 'string' ||
    !DECIMAL.test(minimumStock) ||
    typeof stockStatus !== 'string' ||
    !STATUSES.includes(stockStatus) ||
    typeof isArchived !== 'boolean' ||
    typeof stockVersion !== 'string' ||
    !/^\d{1,19}$/.test(stockVersion)
  ) {
    throw unexpected();
  }
  return {
    id,
    name,
    unit: unit as IngredientUnit,
    stockQuantity,
    minimumStock,
    stockStatus: stockStatus as StockStatus,
    isArchived,
    stockVersion,
  };
}

export async function fetchMovements(
  params: { ingredientId?: string; type?: MovementType; limit?: number; cursor?: string },
  signal?: AbortSignal,
): Promise<MovementPage> {
  const query = new URLSearchParams();
  if (params.ingredientId) query.set('ingredientId', params.ingredientId);
  if (params.type) query.set('type', params.type);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.cursor) query.set('cursor', params.cursor);
  const suffix = query.size > 0 ? `?${query.toString()}` : '';
  const body = await apiGet<{ movements?: unknown; nextCursor?: unknown; ingredient?: unknown }>(
    `/inventory/movements${suffix}`,
    { signal },
  );
  if (!Array.isArray(body.movements) || !nullableString(body.nextCursor)) throw unexpected();
  return {
    movements: body.movements.map(parseMovement),
    nextCursor: body.nextCursor,
    ingredient: body.ingredient === null || body.ingredient === undefined ? null : parseSummary(body.ingredient),
  };
}

export async function submitAdjustment(
  payload: AdjustmentPayload,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<AdjustmentResult> {
  const body = await apiPost<{ replayed?: unknown; movement?: unknown; ingredient?: unknown }>(
    '/inventory/adjustments',
    payload,
    { signal, headers: { 'Idempotency-Key': idempotencyKey } },
  );
  if (typeof body.replayed !== 'boolean') throw unexpected();
  return { replayed: body.replayed, movement: parseMovement(body.movement), ingredient: parseSummary(body.ingredient) };
}

export const TYPE_LABEL: Record<MovementType, string> = {
  INITIAL_STOCK: 'Initial stock',
  STOCK_IN: 'Stock in',
  STOCK_OUT: 'Used for order',
  ADJUSTMENT: 'Count correction',
  WASTE: 'Waste',
};
