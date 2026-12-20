import type { IngredientUnit } from '../ingredients/quantity.js';
import { decimalToThousandths, fromThousandths } from '../ingredients/quantity.js';

/** F10 decision D1 (human-approved 2026-12-20): at most 30 ingredient lines per recipe. */
export const MAX_RECIPE_LINES = 30;
/** F10 decision D2: quantity per dish 0.001 .. 100,000 in the ingredient's base unit (exact thousandths). */
export const RECIPE_QUANTITY_MIN_THOUSANDTHS = 1n;
export const RECIPE_QUANTITY_MAX_THOUSANDTHS = 100_000_000n;

/** One recipe line as the Owner sees it. Stock, costs and minimums are never included. */
export interface RecipeLineView {
  ingredientId: string;
  name: string;
  unit: IngredientUnit;
  /** Canonical "N.ddd" in the ingredient's unit. */
  quantityPerDish: string;
}

export interface RecipeView {
  menuItemId: string;
  lines: RecipeLineView[];
}

export const RECIPE_LINE_SELECT = {
  ingredientId: true,
  quantityPerDish: true,
  ingredient: { select: { name: true, nameKey: true, unit: true } },
} as const;

export interface RecipeLineRow {
  ingredientId: string;
  quantityPerDish: { toFixed(digits: number): string } | string;
  ingredient: { name: string; nameKey: string; unit: IngredientUnit };
}

/** Lines ordered by ingredient name key (stable, case-insensitive), then id. */
export function toRecipeView(menuItemId: string, rows: RecipeLineRow[]): RecipeView {
  const sorted = [...rows].sort((a, b) =>
    a.ingredient.nameKey === b.ingredient.nameKey
      ? a.ingredientId.localeCompare(b.ingredientId)
      : a.ingredient.nameKey < b.ingredient.nameKey
        ? -1
        : 1,
  );
  return {
    menuItemId,
    lines: sorted.map((row) => ({
      ingredientId: row.ingredientId,
      name: row.ingredient.name,
      unit: row.ingredient.unit,
      quantityPerDish: fromThousandths(decimalToThousandths(row.quantityPerDish)),
    })),
  };
}
