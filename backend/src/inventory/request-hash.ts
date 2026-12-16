import { createHash } from 'node:crypto';

/**
 * F08 idempotency (human-approved 2026-12-10, A2 Option 1).
 *
 * The Idempotency-Key header must be a UUID (any version, canonical 8-4-4-4-12 hex form); it is stored lower-cased.
 * request_hash = lowercase hex SHA-256 of a deterministic canonical representation of the VALIDATED request: a JSON
 * array with a fixed field order (no object key-order ambiguity), canonical "N.ddd" quantities, the normalised reason
 * and the authenticated actor id. Two requests share a hash only if every relevant field is identical.
 */
export const IDEMPOTENCY_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseIdempotencyKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  return IDEMPOTENCY_KEY_PATTERN.test(key) ? key : null;
}

export interface CanonicalAdjustment {
  actorId: string;
  ingredientId: string;
  type: 'STOCK_IN' | 'WASTE' | 'ADJUSTMENT';
  /** Canonical "N.ddd" amount for STOCK_IN/WASTE, null for ADJUSTMENT. */
  quantity: string | null;
  /** Canonical "N.ddd" counted stock for ADJUSTMENT, null otherwise. */
  countedStock: string | null;
  expectedStock: string;
  /** Decimal string without leading zeros. */
  expectedStockVersion: string;
  reason: string | null;
}

export function requestHash(request: CanonicalAdjustment): string {
  const canonical = JSON.stringify([
    'f08.adjustment.v1',
    request.actorId.toLowerCase(),
    request.ingredientId.toLowerCase(),
    request.type,
    request.quantity,
    request.countedStock,
    request.expectedStock,
    request.expectedStockVersion,
    request.reason,
  ]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
