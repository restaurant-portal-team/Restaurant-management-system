import type { Prisma } from '../generated/prisma/client.js';
import {
  decimalToThousandths,
  fromThousandths,
  type IngredientUnit,
  type StockStatus,
  stockStatus,
} from './quantity.js';

/**
 * F07 ingredient catalog types (human-approved 2026-12-07).
 *
 * ROW-LOCKING PROTOCOL for every feature that touches ingredient rows (F07 now; F08, F10, F12 later):
 *  1. Work inside ONE interactive transaction with SET LOCAL lock_timeout.
 *  2. Lock the ingredient rows involved BEFORE reading or changing anything that depends on them, always in
 *     ascending id order (deadlock avoidance):
 *       - F07 unit change / archive / edit ........ SELECT ... FROM ingredients WHERE id = $1 FOR UPDATE
 *       - F08 stock-in / adjustment / waste ........ FOR UPDATE, then refuse archived ingredients, update
 *                                                     stock_quantity and insert the movement in the same transaction
 *       - F10 recipe assignment ..................... FOR SHARE on each ingredient (ascending id), refuse archived
 *       - F12 accept order (stock deduction) ......... FOR UPDATE on each ingredient (ascending id); an archived
 *                                                     ingredient counts as unavailable -> the order stays PENDING
 *  3. Because archive/unit change take FOR UPDATE and F10 takes FOR SHARE, a recipe can never be attached to an
 *     ingredient whose unit is being changed or which is being archived at the same time, and vice versa.
 * Historical inventory movements and order records are never modified (inventory_movements is append-only, E1).
 *
 * STOCK-VERSION PROTOCOL (F08, human-approved 2026-12-10; mandatory for F12 and every future stock mutation path):
 *  - ingredients.stock_version starts at 0 for a new ingredient (the INITIAL_STOCK movement is part of creation).
 *  - Every stock mutation updates stock_quantity AND sets stock_version = stock_version + 1 in the same transaction as
 *    its movement insert, while holding the row lock above (F08 adjustments, F12 deductions, any later path).
 *  - F07 edits increment it only when unit, minimum stock or archive status actually change (not for name-only edits
 *    or identical values). Idempotent replays and failed/rolled-back operations never change it.
 */
export const MAX_INGREDIENTS = 1000;
export const INGREDIENT_NAME_MAX = 100;

export interface IngredientView {
  id: string;
  name: string;
  unit: IngredientUnit;
  /** Canonical "N.ddd" decimal string in the base unit. */
  stockQuantity: string;
  minimumStock: string;
  stockStatus: StockStatus;
  isArchived: boolean;
  /** true when the unit can no longer be changed (stock > 0 or any movement / recipe / order reference). */
  unitLocked: boolean;
  createdAt: string;
  updatedAt: string;
}

export const INGREDIENT_VIEW_SELECT = {
  id: true,
  name: true,
  unit: true,
  stockQuantity: true,
  minimumStock: true,
  isArchived: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { inventoryMovements: true, recipeIngredients: true, orderRequirements: true } },
} as const satisfies Prisma.IngredientSelect;

type DecimalLike = { toFixed(digits: number): string } | string;

export interface IngredientRow {
  id: string;
  name: string;
  unit: IngredientUnit;
  stockQuantity: DecimalLike;
  minimumStock: DecimalLike;
  isArchived: boolean;
  createdAt: Date;
  updatedAt: Date;
  _count: { inventoryMovements: number; recipeIngredients: number; orderRequirements: number };
}

export function isUnitLocked(stock: bigint, counts: IngredientRow['_count']): boolean {
  return stock !== 0n || counts.inventoryMovements > 0 || counts.recipeIngredients > 0 || counts.orderRequirements > 0;
}

export function toIngredientView(row: IngredientRow): IngredientView {
  const stock = decimalToThousandths(row.stockQuantity);
  const minimum = decimalToThousandths(row.minimumStock);
  return {
    id: row.id,
    name: row.name,
    unit: row.unit,
    stockQuantity: fromThousandths(stock),
    minimumStock: fromThousandths(minimum),
    stockStatus: stockStatus(stock, minimum),
    isArchived: row.isArchived,
    unitLocked: isUnitLocked(stock, row._count),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
