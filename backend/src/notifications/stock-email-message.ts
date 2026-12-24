import type { IngredientUnit } from '../ingredients/quantity.js';

/** The consumer (lambda/low-stock-notifier) drops messages older than this instead of emailing stale news. */
export const MESSAGE_TTL_MS = 24 * 60 * 60_000;

/** Same shape the staff module stores; no control characters, spaces, quotes or display names. */
const EMAIL = /^[^\s@<>"(),:;\\[\]]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
export const isPlainEmail = (value: string): boolean => value.length <= 254 && EMAIL.test(value);

export type AlertSeverity = 'LOW_STOCK' | 'OUT_OF_STOCK';

/**
 * SQS message contract, schemaVersion 1. lambda/low-stock-notifier/src/validation.mjs validates the same contract; change
 * both together and raise the version for incompatible changes. The event type always equals the stock in the snapshot.
 */
export interface StockEmailMessage {
  schemaVersion: 1;
  eventId: string;
  eventType: 'inventory.low_stock' | 'inventory.out_of_stock';
  occurredAt: string;
  expiresAt: string;
  /** The active owner at publication time, not necessarily at delivery time. */
  recipient: { email: string };
  ingredient: {
    name: string;
    unit: IngredientUnit;
    /** Exact decimal strings read at snapshotAt; the stock may have changed since. */
    stockQuantity: string;
    minimumStock: string;
    snapshotAt: string;
  };
}

export function buildStockEmailMessage(input: {
  eventId: string;
  severity: AlertSeverity;
  occurredAt: Date;
  now: Date;
  email: string;
  ingredient: { name: string; unit: IngredientUnit; stockQuantity: string; minimumStock: string };
}): StockEmailMessage {
  return {
    schemaVersion: 1,
    eventId: input.eventId,
    eventType: input.severity === 'OUT_OF_STOCK' ? 'inventory.out_of_stock' : 'inventory.low_stock',
    occurredAt: input.occurredAt.toISOString(),
    expiresAt: new Date(input.now.getTime() + MESSAGE_TTL_MS).toISOString(),
    recipient: { email: input.email },
    ingredient: { ...input.ingredient, snapshotAt: input.now.toISOString() },
  };
}
