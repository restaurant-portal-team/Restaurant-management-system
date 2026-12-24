import type { Prisma } from '../generated/prisma/client.js';
import { decimalToThousandths, stockStatus } from '../ingredients/quantity.js';

/** Email delay (decision D4): a mistake corrected within this time sends no email. */
export const EMAIL_DELAY_MS = 2 * 60_000;

/**
 * Why the caller synchronises.
 * - STOCK / MINIMUM / ARCHIVE: a genuine transition made through the application.
 * - INITIAL: the ingredient was just created. RECONCILE: a mismatch found by the background reconciler.
 * INITIAL and RECONCILE open episodes in the app only, without an email (decision D5). Escalations of an open episode
 * always create an email event, whatever the cause and however the episode was opened.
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
 * F17: makes the open alert episode of each ingredient match its current stock, and writes the email event a genuine
 * transition requires, inside the CALLER's transaction. No network call happens here.
 *
 * Precondition: the caller holds the ingredient rows FOR UPDATE (or has just inserted them) and has already written the
 * new stock, minimum or archive flag. Only holders of that lock open, escalate or resolve episodes, so the state read
 * here cannot change underneath. Lock order: order -> ingredients (id order) -> stock_alerts (same order) ->
 * notification_outbox. A failure here rolls the caller's transaction back (stock and alerts never disagree).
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
      const created = await tx.stockAlert.create({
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
      if (cause !== 'INITIAL' && cause !== 'RECONCILE') await requestEmail(tx, created.id, severity, now);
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
      if (escalated) {
        summary.escalated += 1;
        await requestEmail(tx, alert.id, severity, now);
      } else summary.deescalated += 1;
    }
  }
  return summary;
}

/**
 * Creates the event of this episode and severity, or makes the existing one current again:
 * - PENDING (waiting, retrying or being published): only its times are refreshed, the worker re-checks it anyway;
 * - SUPERSEDED or FAILED, so never confirmed as published: reactivated;
 * - PUBLISHED: final, so an episode sends one email per severity (apart from rare duplicates).
 * The id, which consumers use for deduplication, never changes. The alert row is already locked by this transaction,
 * which orders this against the worker's superseding check.
 */
async function requestEmail(tx: Tx, alertId: string, severity: Severity, now: Date): Promise<void> {
  const times = { activatedAt: now, availableAt: new Date(now.getTime() + EMAIL_DELAY_MS) };
  const existing = await tx.notificationOutbox.findUnique({
    where: { alertId_severity: { alertId, severity } },
    select: { id: true },
  });
  if (existing === null) {
    await tx.notificationOutbox.create({ data: { alertId, severity, ...times }, select: { id: true } });
    return;
  }
  // PENDING first: a worker can end a pending event as FAILED at any moment, and the second update then catches it.
  const refreshed = await tx.notificationOutbox.updateMany({
    where: { id: existing.id, status: 'PENDING' },
    data: times,
  });
  if (refreshed.count > 0) return;
  await tx.notificationOutbox.updateMany({
    where: { id: existing.id, status: { in: ['SUPERSEDED', 'FAILED'] } },
    data: { status: 'PENDING', attempts: 0, ...times },
  });
}
