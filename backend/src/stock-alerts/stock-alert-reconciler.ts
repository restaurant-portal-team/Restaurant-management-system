import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { errorCode } from '../common/error-code.js';
import { PeriodicTask } from '../common/periodic-task.js';
import type { AppConfig } from '../config/env.validation.js';
import { decimalToThousandths, stockStatus } from '../ingredients/quantity.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { syncStockAlerts } from './stock-alert-sync.js';

export const RECONCILE_INTERVAL_MS = 5 * 60_000;
export const RECONCILE_BATCH = 200;
const TX_OPTIONS = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 } as const;

/**
 * F17: brings alert episodes in line with the CURRENT stock at startup and every five minutes. It covers ingredients that
 * were already low before F17 and changes made outside the application. It cannot reconstruct transitions that happened
 * and were undone in between, and it is not a reason to edit stock in the database directly.
 *
 * Reading is lock-free in batches of 200; only a mismatch opens a transaction, one per ingredient. The ingredient row is
 * locked with SKIP LOCKED, so several API processes and running stock changes never wait for each other: a skipped row is
 * corrected by its lock holder or by the next run. Interrupting a run is harmless, every correction is its own commit.
 */
@Injectable()
export class StockAlertReconciler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('StockAlertReconciler');
  private readonly task = new PeriodicTask(
    () => this.reconcile(),
    RECONCILE_INTERVAL_MS,
    (error) => {
      this.logger.error(`stock_alert_reconcile_failed code=${errorCode(error)}`);
    },
  );
  private stopping = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<AppConfig, true>,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.get('NODE_ENV', { infer: true }) !== 'test') this.task.start(0);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    await this.task.stop();
  }

  /** Returns the number of corrected ingredients. */
  async reconcile(): Promise<number> {
    let corrected = 0;
    let after: string | undefined;
    for (;;) {
      const rows = await this.prisma.ingredient.findMany({
        ...(after === undefined ? {} : { where: { id: { gt: after } } }),
        select: {
          id: true,
          stockQuantity: true,
          minimumStock: true,
          isArchived: true,
          stockAlerts: { where: { openKey: { not: null } }, select: { severity: true } },
        },
        orderBy: { id: 'asc' },
        take: RECONCILE_BATCH,
      });
      for (const row of rows) {
        if (this.stopping) return corrected;
        const status = stockStatus(decimalToThousandths(row.stockQuantity), decimalToThousandths(row.minimumStock));
        const expected = row.isArchived || status === 'HEALTHY' ? undefined : status;
        if (row.stockAlerts[0]?.severity === expected) continue;
        if (await this.correct(row.id)) corrected += 1;
      }
      after = rows.at(-1)?.id;
      if (rows.length < RECONCILE_BATCH || after === undefined) break;
    }
    if (corrected > 0) this.logger.log(`stock_alerts_reconciled ingredients=${String(corrected)}`);
    return corrected;
  }

  private async correct(id: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM ingredients WHERE id = ${id}::uuid FOR UPDATE SKIP LOCKED`;
      if (locked.length === 0) return false;
      const done = await syncStockAlerts(tx, [id], 'RECONCILE');
      return done.opened + done.escalated + done.deescalated + done.resolved > 0;
    }, TX_OPTIONS);
  }
}
