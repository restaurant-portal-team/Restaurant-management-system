import {
  ConflictException,
  GoneException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { errorCode } from '../common/error-code.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { ImageKind } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  bucketOfKey,
  CONFIRM_GRACE_MS,
  finalBucket,
  finalKey,
  MAX_CONFIRM_ATTEMPTS,
  MAX_PENDING_UPLOADS_PER_USER,
  MAX_UPLOAD_BYTES,
  PRESIGN_SECONDS,
  PROCESSING_LEASE_MS,
  stagingKey,
} from './image-keys.js';
import { ImageRejectedError, processImage, ProcessingLimiter, ProcessorBusyError } from './image-processor.js';
import { OBJECT_STORAGE, type ObjectStorage, ObjectMissingError, ObjectTooLargeError } from './object-storage.js';
import { uuidV7 } from './uuid-v7.js';

export const DISABLED_MESSAGE = 'Image uploads are not enabled on this server.';
export const TOO_MANY_PENDING_MESSAGE = `You can have at most ${String(MAX_PENDING_UPLOADS_PER_USER)} unfinished uploads. Wait a few minutes and try again.`;
export const UPLOAD_NOT_FOUND_MESSAGE = 'Upload not found.';
export const IN_PROGRESS_MESSAGE = 'This upload is already being processed. Try again in a moment.';
export const EXPIRED_MESSAGE = 'This upload has expired. Choose the picture again.';
export const CHANGED_MESSAGE = 'The image was changed by another request. Reload and try again.';
export const NOT_UPLOADED_MESSAGE = 'The file has not arrived yet. Upload it first, then confirm.';
export const STORAGE_MESSAGE = 'Image storage is temporarily unavailable. Please try again.';
export const DISH_NOT_FOUND_MESSAGE = 'Dish not found.';
export const ARCHIVED_DISH_MESSAGE = 'Archived dishes cannot get a new image. Unarchive the dish first.';

const REJECTION_TEXT: Record<string, string> = {
  TOO_LARGE: `The file is larger than ${String(MAX_UPLOAD_BYTES / 1024 / 1024)} MB.`,
  EMPTY: 'The file is empty.',
  UNSUPPORTED_FORMAT: 'Only JPG, PNG and WebP images are allowed.',
  MALFORMED: 'The file is not a valid image.',
  ANIMATED: 'Animated images are not allowed.',
  DIMENSIONS: 'The image must be at most 8000 x 8000 pixels and 40 megapixels.',
};

const TX_OPTIONS = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 } as const;
const PRIVATE_URL_SECONDS = PRESIGN_SECONDS;
/** Safety net for a promoted object whose database swap never committed (crash, conflict): deleted after 1 hour. */
const UNCOMMITTED_GRACE_MS = 60 * 60_000;

export interface ImageTarget {
  kind: ImageKind;
  /** Menu item id (DISH), the user's own id (AVATAR) or null (LOGO). */
  targetId: string | null;
}

export interface UploadIntent {
  uploadId: string;
  upload: { url: string; fields: Record<string, string> };
  maxBytes: number;
  expiresAt: string;
}

/** Image reference returned to clients. expiresAt is set only for private (presigned) URLs. */
export interface ImageView {
  url: string;
  expiresAt: string | null;
}

interface ClaimedUpload {
  id: string;
  kind: ImageKind;
  target_id: string | null;
  staging_key: string;
  base_key: string | null;
}

class LeaseLostError extends Error {
  override readonly name = 'LeaseLostError';
}
class ImageChangedError extends Error {
  override readonly name = 'ImageChangedError';
}

/**
 * Maintenance Phase 3 upload workflow. Database transactions are short and never span S3 calls or image processing;
 * a processing lease (fencing token) protects the slow part, so a crashed request can be taken over after 60 s.
 */
@Injectable()
export class ImageUploadsService {
  private readonly logger = new Logger('ImageUploads');
  private readonly storage: ObjectStorage | null;
  private readonly limiter = new ProcessingLimiter(2, 8);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(OBJECT_STORAGE) storage?: ObjectStorage | null,
  ) {
    this.storage = storage ?? null;
  }

  get enabled(): boolean {
    return this.storage !== null;
  }

  private requireStorage(): ObjectStorage {
    if (!this.storage) throw new ServiceUnavailableException(DISABLED_MESSAGE);
    return this.storage;
  }

  // ─── Views ────────────────────────────────────────────────────────────────

  /** Public URL of a published image, or null (no image, or image management disabled: placeholder). */
  publicUrl(key: string | null | undefined): string | null {
    if (!key || !this.storage) return null;
    return this.storage.publicUrl(key);
  }

  /** Short-lived URL of a private avatar, or null. Never cached or logged; a signing failure degrades to initials. */
  async privateView(key: string | null | undefined): Promise<ImageView | null> {
    if (!key || !this.storage) return null;
    try {
      const url = await this.storage.presignPrivateGet(key, PRIVATE_URL_SECONDS);
      return { url, expiresAt: new Date(Date.now() + PRIVATE_URL_SECONDS * 1000).toISOString() };
    } catch (error: unknown) {
      this.logger.warn(`image_presign_failed code=${errorCode(error)}`);
      return null;
    }
  }

  async viewOf(kind: ImageKind, key: string | null): Promise<ImageView | null> {
    if (kind === 'AVATAR') return this.privateView(key);
    const url = this.publicUrl(key);
    return url === null ? null : { url, expiresAt: null };
  }

  // ─── Intent ───────────────────────────────────────────────────────────────

  async createIntent(target: ImageTarget, actor: AuthenticatedStaff, requestId?: string): Promise<UploadIntent> {
    const storage = this.requireStorage();
    const id = uuidV7();
    const key = stagingKey(target.kind, id);
    const expiresAt = new Date(Date.now() + PRESIGN_SECONDS * 1000);

    await this.prisma.$transaction(async (tx) => {
      // Serialises intents of one user, so the pending limit holds under concurrency (short lock, no S3 inside).
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${actor.id}::uuid FOR UPDATE`;
      const pending = await tx.imageUpload.count({
        where: {
          requestedById: actor.id,
          status: { in: ['PENDING', 'PROCESSING'] },
          expiresAt: { gt: new Date(Date.now() - CONFIRM_GRACE_MS) },
        },
      });
      if (pending >= MAX_PENDING_UPLOADS_PER_USER) {
        throw new HttpException(TOO_MANY_PENDING_MESSAGE, HttpStatus.TOO_MANY_REQUESTS);
      }
      const baseKey = await this.currentKey(tx, target, true);
      await tx.imageUpload.create({
        data: {
          id,
          kind: target.kind,
          targetId: target.targetId,
          requestedById: actor.id,
          stagingKey: key,
          baseKey,
          expiresAt,
        },
        select: { id: true },
      });
      // Every staging object is deleted eventually, whether or not the upload is ever confirmed.
      await tx.imageCleanup.create({
        data: {
          bucket: 'PRIVATE',
          objectKey: key,
          reason: 'STAGING',
          notBefore: new Date(expiresAt.getTime() + CONFIRM_GRACE_MS + 5 * 60_000),
        },
        select: { id: true },
      });
    }, TX_OPTIONS);

    let upload: UploadIntent['upload'];
    try {
      upload = await storage.presignUpload(key, MAX_UPLOAD_BYTES, PRESIGN_SECONDS);
    } catch (error: unknown) {
      this.logger.warn(`image_presign_failed code=${errorCode(error)}`);
      await this.prisma.imageUpload.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: 'REJECTED', outcomeCode: 'STORAGE_UNAVAILABLE', completedAt: new Date() },
      });
      throw new ServiceUnavailableException(STORAGE_MESSAGE);
    }
    this.audit('image_upload_authorized', actor, target, requestId, `upload=${id}`);
    return { uploadId: id, upload, maxBytes: MAX_UPLOAD_BYTES, expiresAt: expiresAt.toISOString() };
  }

  /** The target's current image key; with forIntent, also checks that the target accepts a new image. */
  private async currentKey(tx: Prisma.TransactionClient, target: ImageTarget, forIntent = false): Promise<string | null> {
    if (target.kind === 'DISH') {
      const item = await tx.menuItem.findUnique({
        where: { id: target.targetId ?? '' },
        select: { imageKey: true, isArchived: true },
      });
      if (!item) throw new NotFoundException(DISH_NOT_FOUND_MESSAGE);
      if (forIntent && item.isArchived) throw new ConflictException(ARCHIVED_DISH_MESSAGE);
      return item.imageKey;
    }
    if (target.kind === 'AVATAR') {
      const user = await tx.user.findUnique({ where: { id: target.targetId ?? '' }, select: { avatarKey: true } });
      if (!user) throw new NotFoundException(UPLOAD_NOT_FOUND_MESSAGE);
      return user.avatarKey;
    }
    const settings = await tx.restaurantSettings.findUnique({ where: { id: 1 }, select: { logoKey: true } });
    return settings?.logoKey ?? null;
  }

  /** Compare-and-set of the target's key: true only if it still equals `expected`. */
  private async swapKey(
    tx: Prisma.TransactionClient,
    target: ImageTarget,
    expected: string | null,
    next: string | null,
  ): Promise<boolean> {
    const now = new Date();
    if (target.kind === 'DISH') {
      const r = await tx.menuItem.updateMany({
        where: { id: target.targetId ?? '', imageKey: expected },
        data: { imageKey: next, imageUpdatedAt: now },
      });
      return r.count === 1;
    }
    if (target.kind === 'AVATAR') {
      const r = await tx.user.updateMany({
        where: { id: target.targetId ?? '', avatarKey: expected },
        data: { avatarKey: next, avatarUpdatedAt: now },
      });
      return r.count === 1;
    }
    const r = await tx.restaurantSettings.updateMany({
      where: { id: 1, logoKey: expected },
      data: { logoKey: next, logoUpdatedAt: now },
    });
    return r.count === 1;
  }

  // ─── Confirm ──────────────────────────────────────────────────────────────

  async confirm(
    target: ImageTarget,
    uploadId: string,
    actor: AuthenticatedStaff,
    requestId?: string,
  ): Promise<{ image: ImageView | null }> {
    const storage = this.requireStorage();
    const token = randomUUID();
    const graceSeconds = CONFIRM_GRACE_MS / 1000;
    const leaseSeconds = PROCESSING_LEASE_MS / 1000;
    const claimed = await this.prisma.$queryRaw<ClaimedUpload[]>`
      UPDATE image_uploads
         SET status = 'PROCESSING', lease_token = ${token}::uuid,
             lease_until = now() + make_interval(secs => ${leaseSeconds}), attempts = attempts + 1
       WHERE id = ${uploadId}::uuid
         AND requested_by_id = ${actor.id}::uuid
         AND kind = ${target.kind}::image_kind
         AND target_id IS NOT DISTINCT FROM ${target.targetId}::uuid
         AND now() < expires_at + make_interval(secs => ${graceSeconds})
         AND attempts < ${MAX_CONFIRM_ATTEMPTS}
         AND (status = 'PENDING' OR (status = 'PROCESSING' AND lease_until < now()))
      RETURNING id::text AS id, kind, target_id::text AS target_id, staging_key, base_key`;
    const upload = claimed[0];
    if (!upload) return this.unclaimable(target, uploadId, actor);

    let bytes: Buffer;
    try {
      const size = await storage.size('PRIVATE', upload.staging_key);
      if (size === null) {
        await this.release(upload.id, token);
        throw new UnprocessableEntityException(NOT_UPLOADED_MESSAGE);
      }
      if (size > MAX_UPLOAD_BYTES) return await this.reject(upload, token, 'TOO_LARGE', actor, target, requestId);
      bytes = await storage.read('PRIVATE', upload.staging_key, MAX_UPLOAD_BYTES);
    } catch (error: unknown) {
      if (error instanceof HttpException) throw error;
      if (error instanceof ObjectTooLargeError) return this.reject(upload, token, 'TOO_LARGE', actor, target, requestId);
      if (error instanceof ObjectMissingError) {
        await this.release(upload.id, token);
        throw new UnprocessableEntityException(NOT_UPLOADED_MESSAGE);
      }
      return this.storageFailure(upload.id, token, error);
    }

    let processed: Awaited<ReturnType<typeof processImage>>;
    try {
      processed = await this.limiter.run(() => processImage(bytes, target.kind));
    } catch (error: unknown) {
      if (error instanceof ImageRejectedError) return this.reject(upload, token, error.reason, actor, target, requestId);
      if (error instanceof ProcessorBusyError) {
        await this.release(upload.id, token);
        throw new ServiceUnavailableException('The server is busy processing images. Please try again.');
      }
      throw error;
    }

    const key = finalKey(target.kind, target.targetId);
    const bucket = finalBucket(target.kind);
    // Record the promoted key (fenced) together with a deferred cleanup BEFORE writing the object: if the swap never
    // commits, the object is deleted by the sweeper after the safety window; if it commits, the row is closed.
    await this.prisma.$transaction(async (tx) => {
      const r = await tx.imageUpload.updateMany({ where: { id: upload.id, leaseToken: token }, data: { finalKey: key } });
      if (r.count !== 1) throw new ConflictException(IN_PROGRESS_MESSAGE);
      await tx.imageCleanup.create({
        data: { bucket, objectKey: key, reason: 'UNCOMMITTED', notBefore: new Date(Date.now() + UNCOMMITTED_GRACE_MS) },
        select: { id: true },
      });
    }, TX_OPTIONS);

    try {
      await storage.write(
        bucket,
        key,
        processed.data,
        'image/webp',
        bucket === 'PUBLIC' ? 'public, max-age=31536000, immutable' : 'private, no-store',
      );
    } catch (error: unknown) {
      return this.storageFailure(upload.id, token, error);
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        const done = await tx.imageUpload.updateMany({
          where: { id: upload.id, leaseToken: token, status: 'PROCESSING' },
          data: { status: 'CONFIRMED', completedAt: new Date(), leaseToken: null, leaseUntil: null, outcomeCode: null },
        });
        if (done.count !== 1) throw new LeaseLostError('lease lost');
        if (!(await this.swapKey(tx, target, upload.base_key, key))) throw new ImageChangedError('changed');
        await tx.imageCleanup.updateMany({
          where: { objectKey: key, reason: 'UNCOMMITTED', doneAt: null, leaseToken: null },
          data: { doneAt: new Date() },
        });
        await tx.imageCleanup.updateMany({
          where: { objectKey: upload.staging_key, doneAt: null, leaseToken: null },
          data: { notBefore: new Date() },
        });
        if (upload.base_key !== null) {
          await tx.imageCleanup.create({
            data: { bucket: bucketOfKey(upload.base_key), objectKey: upload.base_key, reason: 'REPLACED' },
            select: { id: true },
          });
        }
      }, TX_OPTIONS);
    } catch (error: unknown) {
      if (error instanceof LeaseLostError) throw new ConflictException(IN_PROGRESS_MESSAGE);
      if (error instanceof ImageChangedError) {
        await this.prisma.$transaction(async (tx) => {
          await tx.imageUpload.updateMany({
            where: { id: upload.id, leaseToken: token },
            data: { status: 'REJECTED', outcomeCode: 'IMAGE_CHANGED', completedAt: new Date(), leaseToken: null, leaseUntil: null },
          });
          await tx.imageCleanup.updateMany({
            where: { objectKey: { in: [key, upload.staging_key] }, doneAt: null, leaseToken: null },
            data: { notBefore: new Date() },
          });
        }, TX_OPTIONS);
        throw new ConflictException(CHANGED_MESSAGE);
      }
      // Ambiguous outcome (e.g. the connection dropped during COMMIT): the client retries the confirm; a committed
      // swap answers as CONFIRMED, an uncommitted one is reprocessed after the lease expires.
      throw error;
    }

    this.audit(
      upload.base_key === null ? 'image_uploaded' : 'image_replaced',
      actor,
      target,
      requestId,
      `upload=${upload.id} source=${processed.sourceFormat} bytes=${String(bytes.length)} out=${String(processed.width)}x${String(processed.height)}`,
    );
    return { image: await this.viewOf(target.kind, key) };
  }

  /** Why a confirm could not claim the upload (idempotent success for an already confirmed upload). */
  private async unclaimable(target: ImageTarget, uploadId: string, actor: AuthenticatedStaff): Promise<{ image: ImageView | null }> {
    const row = await this.prisma.imageUpload.findFirst({
      where: { id: uploadId, requestedById: actor.id, kind: target.kind, targetId: target.targetId },
      select: { status: true, finalKey: true, outcomeCode: true, leaseUntil: true },
    });
    if (!row) throw new NotFoundException(UPLOAD_NOT_FOUND_MESSAGE);
    if (row.status === 'CONFIRMED') {
      const current = await this.currentKey(this.prisma, target);
      return { image: current === row.finalKey ? await this.viewOf(target.kind, current) : null };
    }
    if (row.status === 'REJECTED') {
      if (row.outcomeCode === 'IMAGE_CHANGED') throw new ConflictException(CHANGED_MESSAGE);
      throw new UnprocessableEntityException(REJECTION_TEXT[row.outcomeCode ?? ''] ?? EXPIRED_MESSAGE);
    }
    if (row.status === 'PROCESSING' && row.leaseUntil !== null && row.leaseUntil > new Date()) {
      throw new ConflictException(IN_PROGRESS_MESSAGE);
    }
    throw new GoneException(EXPIRED_MESSAGE);
  }

  /** Back to PENDING (retryable: file not there yet, processor busy, storage down). */
  private async release(id: string, token: string): Promise<void> {
    await this.prisma.imageUpload.updateMany({
      where: { id, leaseToken: token },
      data: { status: 'PENDING', leaseToken: null, leaseUntil: null },
    });
  }

  private async storageFailure(id: string, token: string, error: unknown): Promise<never> {
    this.logger.warn(`image_storage_failed code=${errorCode(error)}`);
    await this.release(id, token);
    throw new ServiceUnavailableException(STORAGE_MESSAGE);
  }

  /** Terminal rejection: the staging object is scheduled for deletion and never published. */
  private async reject(
    upload: ClaimedUpload,
    token: string,
    reason: string,
    actor: AuthenticatedStaff,
    target: ImageTarget,
    requestId?: string,
  ): Promise<never> {
    await this.prisma.$transaction(async (tx) => {
      await tx.imageUpload.updateMany({
        where: { id: upload.id, leaseToken: token },
        data: { status: 'REJECTED', outcomeCode: reason, completedAt: new Date(), leaseToken: null, leaseUntil: null },
      });
      await tx.imageCleanup.updateMany({
        where: { objectKey: upload.staging_key, doneAt: null, leaseToken: null },
        data: { notBefore: new Date() },
      });
    }, TX_OPTIONS);
    this.audit('image_rejected', actor, target, requestId, `upload=${upload.id} reason=${reason}`);
    throw new UnprocessableEntityException(REJECTION_TEXT[reason] ?? 'The image was rejected.');
  }

  // ─── Remove ───────────────────────────────────────────────────────────────

  /** Removes the current image (idempotent). The object is deleted by the sweeper, never while referenced. */
  async remove(target: ImageTarget, actor: AuthenticatedStaff, requestId?: string): Promise<void> {
    this.requireStorage();
    const removed = await this.prisma.$transaction(async (tx) => {
      const current = await this.currentKey(tx, target);
      if (current === null) return null;
      if (!(await this.swapKey(tx, target, current, null))) throw new ConflictException(CHANGED_MESSAGE);
      await tx.imageCleanup.create({
        data: { bucket: bucketOfKey(current), objectKey: current, reason: 'REMOVED' },
        select: { id: true },
      });
      return current;
    }, TX_OPTIONS);
    if (removed !== null) this.audit('image_removed', actor, target, requestId);
  }

  /** Privacy-safe audit line: ids, kind, action and technical metadata only (never URLs, signatures or image data). */
  private audit(action: string, actor: AuthenticatedStaff, target: ImageTarget, requestId?: string, detail = ''): void {
    this.logger.log(
      `${action} actor=${actor.id} kind=${target.kind} target=${target.targetId ?? 'logo'}${detail ? ` ${detail}` : ''} [${requestId ?? '-'}]`,
    );
  }
}
