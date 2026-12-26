import { ApiError, apiGet, apiPut } from '../../lib/api-client';
import type { IngredientUnit } from '../ingredients/quantity-input';

/** F10 decisions D1/D2 (mirrors the backend; the server remains the authority). */
export const MAX_RECIPE_LINES = 30;
const MAX_THOUSANDTHS = 100_000_000n;

/** Contract of GET/PUT /api/v1/menu-items/:id/recipe (OWNER only; never shown to customers). */
export interface RecipeLine {
  ingredientId: string;
  name: string;
  unit: IngredientUnit;
  /** Canonical "N.ddd" in the ingredient's unit, for ONE dish. */
  quantityPerDish: string;
}
export interface Recipe {
  menuItemId: string;
  lines: RecipeLine[];
}
/** The response also carries the updated dish; the page refetches the menu list instead of parsing it here. */
export interface SavedRecipe {
  recipe: Recipe;
  /** D3: an empty recipe took an available dish off the menu. */
  takenOffMenu: boolean;
}
export interface RecipeLineInput {
  ingredientId: string;
  quantityPerDish: string;
}

const UNITS: readonly string[] = ['G', 'ML', 'PCS'];
const DECIMAL = /^\d+\.\d{3}$/;
const unexpected = () => new ApiError('Unexpected response from the server.', null);

function parseLine(value: unknown): RecipeLine {
  if (typeof value !== 'object' || value === null) throw unexpected();
  const { ingredientId, name, unit, quantityPerDish } = value as Record<string, unknown>;
  if (
    typeof ingredientId !== 'string' ||
    typeof name !== 'string' ||
    typeof unit !== 'string' ||
    !UNITS.includes(unit) ||
    typeof quantityPerDish !== 'string' ||
    !DECIMAL.test(quantityPerDish)
  ) {
    throw unexpected();
  }
  return { ingredientId, name, unit: unit as IngredientUnit, quantityPerDish };
}

function parseRecipe(value: unknown): Recipe {
  if (typeof value !== 'object' || value === null) throw unexpected();
  const { menuItemId, lines } = value as Record<string, unknown>;
  if (typeof menuItemId !== 'string' || !Array.isArray(lines)) throw unexpected();
  return { menuItemId, lines: lines.map(parseLine) };
}

export async function fetchRecipe(menuItemId: string, signal?: AbortSignal): Promise<Recipe> {
  const body = await apiGet<{ recipe?: unknown }>(`/menu-items/${encodeURIComponent(menuItemId)}/recipe`, { signal });
  return parseRecipe(body.recipe);
}

export async function saveRecipe(menuItemId: string, lines: RecipeLineInput[]): Promise<SavedRecipe> {
  const body = await apiPut<{ recipe?: unknown; takenOffMenu?: unknown }>(
    `/menu-items/${encodeURIComponent(menuItemId)}/recipe`,
    { lines },
  );
  if (typeof body.takenOffMenu !== 'boolean') throw unexpected();
  return { recipe: parseRecipe(body.recipe), takenOffMenu: body.takenOffMenu };
}

export type QuantityResult = { ok: true; value: string } | { ok: false; error: string };

/**
 * Validates a typed quantity for ONE dish in the ingredient's base unit (D2: 0.001 .. 100,000; PCS whole numbers).
 * Thousands separators are accepted and removed. Returns the canonical "N.ddd" string sent to the API.
 */
export function parseRecipeQuantity(raw: string, unit: IngredientUnit): QuantityResult {
  const text = raw.trim().replace(/,/g, '');
  if (text === '') return { ok: false, error: 'Enter a quantity.' };
  const match = /^(\d{1,6})(?:\.(\d{1,3}))?$/.exec(text);
  if (!match) return { ok: false, error: 'Use a number with at most 3 decimal places.' };
  const whole = match[1] ?? '0';
  const fraction = (match[2] ?? '').padEnd(3, '0');
  const thousandths = BigInt(whole) * 1000n + BigInt(fraction);
  if (thousandths === 0n) return { ok: false, error: 'The quantity must be greater than 0.' };
  if (thousandths > MAX_THOUSANDTHS) return { ok: false, error: 'Use at most 100,000.' };
  if (unit === 'PCS' && thousandths % 1000n !== 0n) return { ok: false, error: 'Pieces must be a whole number.' };
  const canonicalWhole = (thousandths / 1000n).toString();
  return { ok: true, value: `${canonicalWhole}.${(thousandths % 1000n).toString().padStart(3, '0')}` };
}
