import { ApiError, apiGet, apiPatch, apiPost } from '../../lib/api-client';
import type { IngredientUnit } from './quantity-input';

export type StockStatus = 'HEALTHY' | 'LOW_STOCK' | 'OUT_OF_STOCK';

/** Contract of /api/v1/ingredients items (OWNER only; never exposed to customers). */
export interface Ingredient {
  id: string;
  name: string;
  unit: IngredientUnit;
  /** Canonical "N.ddd" decimal string in the base unit. */
  stockQuantity: string;
  minimumStock: string;
  stockStatus: StockStatus;
  isArchived: boolean;
  unitLocked: boolean;
  createdAt: string;
  updatedAt: string;
}

const UNITS: readonly string[] = ['G', 'ML', 'PCS'];
const STATUSES: readonly string[] = ['HEALTHY', 'LOW_STOCK', 'OUT_OF_STOCK'];
const DECIMAL = /^\d+\.\d{3}$/;
const unexpected = () => new ApiError('Unexpected response from the server.', null);

function parseIngredient(value: unknown): Ingredient {
  if (typeof value !== 'object' || value === null) throw unexpected();
  const { id, name, unit, stockQuantity, minimumStock, stockStatus, isArchived, unitLocked, createdAt, updatedAt } =
    value as Record<string, unknown>;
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
    typeof unitLocked !== 'boolean' ||
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string'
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
    unitLocked,
    createdAt,
    updatedAt,
  };
}

const ingredientOf = (body: { ingredient?: unknown }): Ingredient => parseIngredient(body.ingredient);

export async function fetchIngredients(signal?: AbortSignal): Promise<Ingredient[]> {
  const body = await apiGet<{ ingredients?: unknown }>('/ingredients', { signal });
  if (!Array.isArray(body.ingredients)) throw unexpected();
  return body.ingredients.map(parseIngredient);
}

export interface NewIngredient {
  name: string;
  unit: IngredientUnit;
  initialStock: string;
  minimumStock: string;
}

export async function createIngredient(input: NewIngredient): Promise<Ingredient> {
  return ingredientOf(await apiPost<{ ingredient?: unknown }>('/ingredients', input));
}

export interface IngredientChanges {
  name?: string;
  unit?: IngredientUnit;
  minimumStock?: string;
  isArchived?: boolean;
}

export async function updateIngredient(id: string, changes: IngredientChanges): Promise<Ingredient> {
  return ingredientOf(await apiPatch<{ ingredient?: unknown }>(`/ingredients/${encodeURIComponent(id)}`, changes));
}

export const STATUS_LABEL: Record<StockStatus, string> = {
  HEALTHY: 'Healthy',
  LOW_STOCK: 'Low stock',
  OUT_OF_STOCK: 'Out of stock',
};

/** Trim and collapse whitespace like the server (NFC is applied by the server too). */
export function normalizeNameInput(raw: string): string {
  return raw.normalize('NFC').trim().replace(/\s+/g, ' ');
}
