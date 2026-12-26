import { ApiError } from '../../lib/api-client';
import type { AdjustmentPayload } from './inventory-api';

/**
 * Idempotency-Key lifecycle for F08 stock mutations (human-approved 2026-12-10).
 *
 * - One key per LOGICAL submission. A retry of that submission reuses the same key AND the identical payload.
 * - A lost response (network failure / timeout: ApiError.status === null) leaves the outcome UNKNOWN: the key and payload
 *   are kept, nothing is resubmitted automatically, and the Owner may "retry safely" (same key -> the server replays the
 *   original result if it was applied, or applies it once if not).
 * - A confirmed response (2xx success or an HTTP error) ends the submission: the next operation gets a new key.
 */
export type Outcome =
  { kind: 'success' } | { kind: 'rejected'; status: number; message: string } | { kind: 'unknown'; message: string };

export interface PendingSubmission {
  key: string;
  payload: AdjustmentPayload;
}

export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

export function classify(error: unknown): Outcome {
  if (error instanceof ApiError && error.status !== null) {
    return { kind: 'rejected', status: error.status, message: error.message };
  }
  return {
    kind: 'unknown',
    message:
      'We could not confirm whether this was saved (the connection failed). Retry safely to finish it, or check the history first.',
  };
}

/** Same logical submission = identical payload (field order independent). */
export function samePayload(a: AdjustmentPayload, b: AdjustmentPayload): boolean {
  const canonical = (p: AdjustmentPayload) =>
    JSON.stringify([
      p.ingredientId,
      p.type,
      p.quantity ?? null,
      p.countedStock ?? null,
      p.expectedStock,
      p.expectedStockVersion,
      p.reason ?? null,
    ]);
  return canonical(a) === canonical(b);
}
