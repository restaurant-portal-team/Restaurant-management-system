import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { errorCode } from '../common/error-code.js';
import { PeriodicTask } from '../common/periodic-task.js';
import type { AppConfig } from '../config/env.validation.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { bucketOfKey, CONFIRM_GRACE_MS } from './image-keys.js';
import { OBJECT_STORAGE, type ObjectStorage } from './object-storage.js';

export const SWEEP_INTERVAL_MS = 60_000;
export const SWEEP_BATCH = 20;
const CLEANUP_LEASE_SECONDS = 120;
const PURGE_INTERVAL_MS = 60 * 60_000;
const MAX_BACKOFF_MINUTES = 60;

interface ClaimedCleanup {
  id: string;
  bucket: 'PUBLIC' | 'PRIVATE';
  object_key: string;
  attempts: number;
}

export interface SweepResult {
  expired: number;
  deleted: number;
  skippedReferenced: number;
  failed: number;
  purged: number;
}

/**
 * Maintenance Phase 3: expires abandoned uploads and deletes obsolete objects (staging, replaced, removed, rejected or
 * never-committed images). Safe across replicas: cleanup rows are claimed with FOR UPDATE SKIP LOCKED plus a lease
 * token, and completion is fenced by that token. A key that is referenced by a live record (dish, user, logo, or an
 * upload still holding a processing lease) is never deleted. Failures keep the row with exponential backoff, so no
 * outstanding cleanup is ever lost. Retention runs through purge_image_records() (the runtime role has no DELETE).
 */
@Injectable()
export class ImageCleanupSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('ImageCleanup');
  private readonly storage: ObjectStorage | null;
  private readonly task = new PeriodicTask(
    () => this.sweep(),
    SWEEP_INTERVAL_MS,
    (error) => {
      this.logger.error(`image_sweep_failed code=${errorCode(error)}`);
    },
  );
  private lastPurge = 0;
  private stopping = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<AppConfig, true>,
    @Optional() @Inject(OBJECT_STORAGE) storage?: ObjectStorage | null,
  ) {
    this.storage = storage ?? null;
  }

  onApplicationBootstrap(): void {
    // Disabled mode: no sweeper and therefore no AWS call at all.
    if (this.storage && this.config.get('NODE_ENV', { infer: true }) !== 'test') this.task.start(15_000);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    await this.task.stop();
  }

  async sweep(now = Date.now()): Promise<SweepResult> {
    const result: SweepResult = { expired: 0, deleted: 0, skippedReferenced: 0, failed: 0, purged: 0 };
    if (!this.storage) return result;
    result.expired = await this.expireUploads();
    for (let batch = 0; batch < 5 && !this.stopping; batch += 1) {
      const rows = await this.claim();
      for (const row of rows) await this.handle(row, result);
      if (rows.length < SWEEP_BATCH) break;
    }
    if (now - this.lastPurge >= PURGE_INTERVAL_MS) {
      const purged = await this.prisma.$queryRaw<{ n: number }[]>`SELECT purge_image_records() AS n`;
      result.purged = purged[0]?.n ?? 0;
      this.lastPurge = now;
    }
    if (result.expired + result.deleted + result.failed + result.purged > 0) {
      this.logger.log(
        `image_sweep expired=${String(result.expired)} deleted=${String(result.deleted)} referenced=${String(result.skippedReferenced)} failed=${String(result.failed)} purged=${String(result.purged)}`,
      );
    }
    return result;
  }

  /** Uploads past their confirm deadline whose lease (if any) has run out. */
  private async expireUploads(): Promise<number> {
    const graceSeconds = CONFIRM_GRACE_MS / 1000;
    return this.prisma.$executeRaw`
      UPDATE image_uploads
         SET status = 'EXPIRED', completed_at = now(), lease_token = NULL, lease_until = NULL, outcome_code = 'EXPIRED'
       WHERE status IN ('PENDING', 'PROCESSING')
         AND expires_at + make_interval(secs => ${graceSeconds}) < now()
         AND (lease_until IS NULL OR lease_until < now())`;
  }

  private async claim(): Promise<(ClaimedCleanup & { token: string })[]> {
    const token = randomUUID();
    const rows = await this.prisma.$queryRaw<ClaimedCleanup[]>`
      UPDATE image_cleanup
         SET lease_token = ${token}::uuid, lease_until = now() + make_interval(secs => ${CLEANUP_LEASE_SECONDS}),
             attempts = attempts + 1
       WHERE id IN (SELECT id FROM image_cleanup
                     WHERE done_at IS NULL AND not_before <= now() AND (lease_until IS NULL OR lease_until < now())
                     ORDER BY not_before
                     LIMIT ${SWEEP_BATCH}
                     FOR UPDATE SKIP LOCKED)
      RETURNING id::text AS id, bucket::text AS bucket, object_key, attempts`;
    return rows.map((row) => ({ ...row, token }));
  }

  private async referenced(key: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ used: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM menu_items WHERE image_key = ${key})
          OR EXISTS (SELECT 1 FROM users WHERE avatar_key = ${key})
          OR EXISTS (SELECT 1 FROM restaurant_settings WHERE logo_key = ${key})
          OR EXISTS (SELECT 1 FROM image_uploads WHERE final_key = ${key} AND status = 'PROCESSING' AND lease_until > now())
          AS used`;
    return rows[0]?.used === true;
  }

  private async handle(row: ClaimedCleanup & { token: string }, result: SweepResult): Promise<void> {
    try {
      // Defence in depth: the bucket stored with the row must match the key prefix (also a DB CHECK).
      if (bucketOfKey(row.object_key) !== row.bucket) throw new Error('bucket mismatch');
      if (await this.referenced(row.object_key)) {
        result.skippedReferenced += 1;
      } else {
        await this.storage?.remove(row.bucket, row.object_key);
        result.deleted += 1;
      }
      await this.prisma.imageCleanup.updateMany({
        where: { id: row.id, leaseToken: row.token },
        data: { doneAt: new Date(), leaseToken: null, leaseUntil: null },
      });
    } catch (error: unknown) {
      result.failed += 1;
      this.logger.warn(`image_cleanup_retry code=${errorCode(error)} attempts=${String(row.attempts)}`);
      const minutes = Math.min(2 ** Math.min(row.attempts, 6), MAX_BACKOFF_MINUTES);
      await this.prisma.imageCleanup.updateMany({
        where: { id: row.id, leaseToken: row.token },
        data: { leaseToken: null, leaseUntil: null, notBefore: new Date(Date.now() + minutes * 60_000) },
      });
    }
  }
}
