import type { Prisma } from '../generated/prisma/client.js';
import { decimalToThousandths, stockStatus } from '../ingredients/quantity.js';

/**
 * Why the caller synchronises.
 * - STOCK / MINIMUM / ARCHIVE: a genuine transition made through the application.
 * - INITIAL: the ingredient was just created. RECONCILE: a mismatch found by the background reconciler.
 * The cause only decides the resolution reason; alerts are shown in the Owner dashboard (bell and alert page).
 */
export type SyncCause = 'STOCK' | 'MINIMUM' | 'ARCHIVE' | 'INITIAL' | 'RECONCILE';

export interface SyncSummary {
  opened: number;
  escalated: number;
  deescalated: number;
  resolved: number;
}

type Tx = Prisma.TransactionClient;
type Severity = 'LOW_STOCK' | 'OUT_OF_STOCK';

/**
 * F17: makes the open alert episode of each ingredient match its current stock, inside the CALLER's transaction.
 * No network call happens here.
 *
 * Precondition: the caller holds the ingredient rows FOR UPDATE (or has just inserted them) and has already written the
 * new stock, minimum or archive flag. Only holders of that lock open, escalate or resolve episodes, so the state read
 * here cannot change underneath. Lock order: order -> ingredients (id order) -> stock_alerts (same order).
 * A failure here rolls the caller's transaction back (stock and alerts never disagree).
 */
export async function syncStockAlerts(
  tx: Tx,
  ingredientIds: readonly string[],
  cause: SyncCause,
  now: Date = new Date(),
): Promise<SyncSummary> {
  const summary: SyncSummary = { opened: 0, escalated: 0, deescalated: 0, resolved: 0 };
  const ids = [...new Set(ingredientIds)].sort();
  if (ids.length === 0) return summary;

  const ingredients = await tx.ingredient.findMany({
    where: { id: { in: ids } },
    select: { id: true, stockQuantity: true, minimumStock: true, isArchived: true },
    orderBy: { id: 'asc' },
  });
  const open = await tx.stockAlert.findMany({
    where: { openKey: { in: ids } },
    select: { id: true, ingredientId: true, severity: true },
  });
  const openByIngredient = new Map(open.map((alert) => [alert.ingredientId, alert]));

  for (const ingredient of ingredients) {
    const status = stockStatus(
      decimalToThousandths(ingredient.stockQuantity),
      decimalToThousandths(ingredient.minimumStock),
    );
    const severity: Severity | null = ingredient.isArchived || status === 'HEALTHY' ? null : status;
    const alert = openByIngredient.get(ingredient.id);

    if (alert === undefined) {
      if (severity === null) continue;
      await tx.stockAlert.create({
        data: {
          ingredientId: ingredient.id,
          openKey: ingredient.id,
          severity,
          openedAt: now,
          severityChangedAt: now,
        },
        select: { id: true },
      });
      summary.opened += 1;
    } else if (severity === null) {
      await tx.stockAlert.update({
        where: { id: alert.id },
        data: {
          openKey: null,
          resolvedAt: now,
          resolution: ingredient.isArchived ? 'ARCHIVED' : cause === 'MINIMUM' ? 'MINIMUM_CHANGED' : 'STOCK_RECOVERED',
        },
        select: { id: true },
      });
      summary.resolved += 1;
    } else if (severity !== alert.severity) {
      const escalated = severity === 'OUT_OF_STOCK';
      await tx.stockAlert.update({
        where: { id: alert.id },
        data: {
          severity,
          severityChangedAt: now,
          // A higher version makes read requests for the previous severity stale.
          ...(escalated ? { version: { increment: 1 }, readAt: null, readById: null } : {}),
        },
        select: { id: true },
      });
      if (escalated) summary.escalated += 1;
      else summary.deescalated += 1;
    }
  }
  return summary;
}

