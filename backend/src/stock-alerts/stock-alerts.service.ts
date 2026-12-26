import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { decimalToThousandths, fromThousandths, stockStatus } from '../ingredients/quantity.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isTransientDbError } from '../tables/tables.service.js';
import type { ReadAlertItem } from './dto/stock-alerts.dto.js';
import {
  type MarkReadResult,
  MAX_ALERTS,
  type StockAlertCounts,
  type StockAlertList,
  type StockAlertView,
} from './stock-alerts.types.js';

export const BUSY_MESSAGE = 'Alerts are being updated by another request. Please try again.';
const TX_OPTIONS = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 } as const;

const ALERT_SELECT = {
  id: true,
  version: true,
  openedAt: true,
  readAt: true,
  ingredient: {
    select: { id: true, name: true, unit: true, stockQuantity: true, minimumStock: true, isArchived: true },
  },
} as const satisfies Prisma.StockAlertSelect;

/**
 * F17 Owner low-stock alerts (human-approved 2026-12-24). Stock, minimum and status always come from the ingredient row;
 * the episode only adds its identity, version and read state. Reading an alert never resolves it.
 */
@Injectable()
export class StockAlertsService {
  private readonly logger = new Logger('StockAlerts');

  constructor(private readonly prisma: PrismaService) {}

  /** Open alerts, OUT_OF_STOCK first, then the oldest first. The counts describe exactly the returned list. */
  async list(): Promise<StockAlertList> {
    const rows = await this.prisma.stockAlert.findMany({
      where: { openKey: { not: null } },
      select: ALERT_SELECT,
      orderBy: [{ openedAt: 'asc' }, { id: 'asc' }],
      take: MAX_ALERTS,
    });
    const alerts: StockAlertView[] = [];
    for (const row of rows) {
      const stock = decimalToThousandths(row.ingredient.stockQuantity);
      const minimum = decimalToThousandths(row.ingredient.minimumStock);
      const status = stockStatus(stock, minimum);
      // Only possible after a direct database edit; the reconciler resolves such an episode.
      if (status === 'HEALTHY' || row.ingredient.isArchived) continue;
      alerts.push({
        id: row.id,
        version: row.version,
        ingredientId: row.ingredient.id,
        ingredientName: row.ingredient.name,
        unit: row.ingredient.unit,
        stockQuantity: fromThousandths(stock),
        minimumStock: fromThousandths(minimum),
        stockStatus: status,
        openedAt: row.openedAt.toISOString(),
        isRead: row.readAt !== null,
      });
    }
    const rank = (view: StockAlertView) => (view.stockStatus === 'OUT_OF_STOCK' ? 0 : 1);
    alerts.sort((a, b) => rank(a) - rank(b));
    return { alerts, activeCount: alerts.length, unreadCount: alerts.filter((a) => !a.isRead).length };
  }

  async counts(): Promise<StockAlertCounts> {
    // Derived from the same query as the list, so the bell and the page cannot disagree.
    const { activeCount, unreadCount } = await this.list();
    return { activeCount, unreadCount };
  }

  /**
   * Marks exactly the versions the owner saw. Stale versions, resolved, unknown and already read alerts are ignored, so
   * a retry is harmless and a late request cannot hide an escalation. Rows are locked in ingredient order, like every
   * stock change locks them, so the two cannot deadlock.
   */
  async markRead(items: readonly ReadAlertItem[], actorId: string, requestId?: string): Promise<MarkReadResult> {
    const seen = new Map(items.map((item) => [item.id.toLowerCase(), item.version]));
    let marked: number;
    try {
      marked = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
        const locked = await tx.$queryRaw<{ id: string; version: number }[]>`
          SELECT id::text AS id, version FROM stock_alerts
           WHERE id = ANY(${[...seen.keys()]}::uuid[]) AND open_key IS NOT NULL AND read_at IS NULL
           ORDER BY open_key FOR UPDATE`;
        const ids = locked.filter((row) => seen.get(row.id) === row.version).map((row) => row.id);
        if (ids.length === 0) return 0;
        const { count } = await tx.stockAlert.updateMany({
          where: { id: { in: ids }, openKey: { not: null }, readAt: null },
          data: { readAt: new Date(), readById: actorId },
        });
        return count;
      }, TX_OPTIONS);
    } catch (error: unknown) {
      if (isTransientDbError(error)) throw new ServiceUnavailableException(BUSY_MESSAGE);
      throw error;
    }
    if (marked > 0) {
      this.logger.log(`stock_alerts_read count=${String(marked)} actor=${actorId} [${requestId ?? '-'}]`);
    }
    return { ...(await this.counts()), marked, ignored: seen.size - marked };
  }
}
