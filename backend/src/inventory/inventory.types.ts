import type { IngredientUnit, StockStatus } from '../ingredients/quantity.js';

/**
 * F08 inventory adjustments and stock history (human-approved 2026-12-10).
 *
 * History pagination: keyset ordering by (created_at DESC, id DESC) - deterministic because id is unique. The cursor is
 * the exact (microsecond) created_at and id of the last row returned, so under stable data no row is duplicated or
 * skipped. Rows inserted after the first page are newer than every cursor and appear only when the list is reloaded
 * from the top; continuing with an existing cursor never returns them and never skips older rows.
 * Names: ingredientName and actor.fullName are the CURRENT names (the schema keeps no historical name snapshots).
 */
export const ADJUSTMENT_TYPES = ['STOCK_IN', 'WASTE', 'ADJUSTMENT'] as const;
export type AdjustmentType = (typeof ADJUSTMENT_TYPES)[number];
export const MOVEMENT_TYPES = ['INITIAL_STOCK', 'STOCK_IN', 'STOCK_OUT', 'ADJUSTMENT', 'WASTE'] as const;
export type MovementType = (typeof MOVEMENT_TYPES)[number];

export const HISTORY_LIMIT_DEFAULT = 50;
export const HISTORY_LIMIT_MAX = 100;
export const REASON_MAX = 300;

export interface MovementView {
  id: string;
  ingredientId: string;
  /** Current ingredient name (not a historical snapshot). */
  ingredientName: string;
  unit: IngredientUnit;
  type: MovementType;
  /** Signed canonical decimal: an increase is "2500.000", a decrease "-12.000". */
  quantityDelta: string;
  /** Stock right after THIS movement (historical), not the current stock. */
  balanceAfter: string;
  reason: string | null;
  orderId: string | null;
  /** Current actor name (not a historical snapshot). */
  actor: { id: string; fullName: string };
  /** ISO 8601 UTC timestamp (history rows carry microseconds). */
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
  /** Opaque decimal string; send it back as expectedStockVersion. */
  stockVersion: string;
}

export interface AdjustmentResult {
  /** true when this response was rebuilt from an earlier movement with the same Idempotency-Key (no new mutation). */
  replayed: boolean;
  movement: MovementView;
  /** CURRENT ingredient state at response time (may differ from movement.balanceAfter after later movements). */
  ingredient: StockSummary;
}

const CURSOR_PATTERN =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}|${id}`, 'utf8').toString('base64url');
}

/** Strict cursor validation: base64url of "<ISO UTC with 6 fractional digits>|<lowercase UUID>". */
export function decodeCursor(cursor: string): { createdAt: string; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(cursor)) return null;
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  if (Buffer.from(decoded, 'utf8').toString('base64url') !== cursor) return null;
  const match = CURSOR_PATTERN.exec(decoded);
  if (!match || Number.isNaN(Date.parse(match[1] ?? ''))) return null;
  return { createdAt: match[1] ?? '', id: match[2] ?? '' };
}
