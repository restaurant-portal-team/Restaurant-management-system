/**
 * Maintenance Phase 3 (human-approved 2026-12-25): image upload workflow against real PostgreSQL (restaurant_test as
 * restaurant_app) with an in-memory object storage. Covers the pending limit under concurrency, verified promotion,
 * idempotent confirm, replacement and removal races, crash recovery, storage failures, IDOR, the replica-safe sweeper,
 * expiry, privileges and disabled mode. Fixtures are named "zz-mp3-<run id>"; accounts are deactivated in afterAll and
 * the fixture dish is reused across runs (the runtime role cannot delete rows).
 */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { randomBytes, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import { hashPassword } from '../../src/auth/password.js';
import type { AppConfig } from '../../src/config/env.validation.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { ImageCleanupSweeper } from '../../src/images/image-cleanup.sweeper.js';
import { FINAL_KEY, MAX_PENDING_UPLOADS_PER_USER, MAX_UPLOAD_BYTES } from '../../src/images/image-keys.js';
import { type ImageTarget, ImageUploadsService } from '../../src/images/image-uploads.service.js';
import { MenuService } from '../../src/menu/menu.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { FakeObjectStorage } from '../support/fake-object-storage.js';
import { jpegWithGps, png, SVG, webp } from '../support/image-fixtures.js';
import { connectIsolated } from './isolated-db.js';

const RUN = `zz-mp3-${randomBytes(3).toString('hex')}`;
const FIXTURE = 'zz-mp3 fixture';

let prisma: PrismaClient;
let connected: PrismaClient | undefined;
let db: PrismaService;
let storage: FakeObjectStorage;
let service: ImageUploadsService;
let sweeper: ImageCleanupSweeper;
const staff: Record<'owner' | 'cook' | 'waiter', AuthenticatedStaff> = {} as never;
let dishId: string;
const audit: string[] = [];
const config = { get: () => 'test' } as unknown as ConfigService<AppConfig, true>;

const avatarOf = (actor: AuthenticatedStaff): ImageTarget => ({ kind: 'AVATAR', targetId: actor.id });
const dish = (): ImageTarget => ({ kind: 'DISH', targetId: dishId });
const LOGO: ImageTarget = { kind: 'LOGO', targetId: null };

async function status(id: string) {
  return prisma.imageUpload.findUniqueOrThrow({ where: { id } });
}
async function avatarKey(actor: AuthenticatedStaff): Promise<string | null> {
  return (await prisma.user.findUniqueOrThrow({ where: { id: actor.id }, select: { avatarKey: true } })).avatarKey;
}
async function dishKey(): Promise<string | null> {
  return (await prisma.menuItem.findUniqueOrThrow({ where: { id: dishId }, select: { imageKey: true } })).imageKey;
}
async function logoKey(): Promise<string | null> {
  return (await prisma.restaurantSettings.findUniqueOrThrow({ where: { id: 1 }, select: { logoKey: true } })).logoKey;
}
/** Intent + browser upload of `bytes` into the staging key (what the presigned POST does). */
async function staged(target: ImageTarget, actor: AuthenticatedStaff, bytes: Buffer): Promise<string> {
  const intent = await service.createIntent(target, actor);
  storage.put('PRIVATE', intent.upload.fields.key ?? '', bytes);
  return intent.uploadId;
}
/** Makes every outstanding cleanup row of this run due now (instead of waiting for its delay). */
async function dueNow(keys: string[]): Promise<void> {
  await prisma.imageCleanup.updateMany({ where: { objectKey: { in: keys }, doneAt: null }, data: { notBefore: new Date(Date.now() - 1000) } });
}
async function code(promise: Promise<unknown>): Promise<number> {
  try {
    await promise;
    return 200;
  } catch (error: unknown) {
    return (error as { getStatus?: () => number }).getStatus?.() ?? 500;
  }
}

describe('Maintenance Phase 3 images (restaurant_test, real PostgreSQL)', () => {
  beforeAll(async () => {
    prisma = await connectIsolated();
    connected = prisma;
    db = prisma as unknown as PrismaService;
    for (const [key, role] of [
      ['owner', 'OWNER'],
      ['cook', 'KITCHEN_STAFF'],
      ['waiter', 'WAITER'],
    ] as const) {
      const email = `${RUN}-${key}@example.test`;
      const user = await prisma.user.create({
        data: {
          fullName: `Zz Mp3 ${key}`,
          email,
          role,
          isActive: true,
          activatedAt: new Date(),
          passwordHash: await hashPassword(randomBytes(24).toString('base64url')),
        },
        select: { id: true, fullName: true },
      });
      staff[key] = { id: user.id, fullName: user.fullName, email, role, sessionId: 'n/a' };
    }
    const existing = await prisma.menuItem.findFirst({ where: { name: `${FIXTURE} dish` }, select: { id: true, isArchived: true } });
    if (existing) {
      dishId = existing.id;
      if (existing.isArchived) await prisma.menuItem.update({ where: { id: dishId }, data: { isArchived: false } });
    } else {
      const menu = new MenuService(db);
      const category =
        (await prisma.menuCategory.findFirst({ where: { name: FIXTURE }, select: { id: true } })) ??
        (await menu.createCategory({ name: FIXTURE }, staff.owner));
      dishId = (await menu.createItem({ name: `${FIXTURE} dish`, categoryId: category.id, price: '100' }, staff.owner)).id;
    }
  }, 60_000);

  beforeEach(() => {
    storage = new FakeObjectStorage();
    service = new ImageUploadsService(db, storage);
    sweeper = new ImageCleanupSweeper(db, config, storage);
    audit.length = 0;
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((m: unknown) => {
        audit.push(String(m));
      });
    }
  });

  afterAll(async () => {
    if (!connected) return;
    // Leave no published image behind on shared rows (fixture dish, singleton logo); objects lived only in memory.
    await prisma.menuItem.update({ where: { id: dishId }, data: { imageKey: null, imageUpdatedAt: null } });
    await prisma.restaurantSettings.update({ where: { id: 1 }, data: { logoKey: null, logoUpdatedAt: null } });
    const ids = Object.values(staff).map((s) => s.id);
    await prisma.user.updateMany({ where: { id: { in: ids }, email: { startsWith: RUN } }, data: { isActive: false, deactivatedAt: new Date() } });
    await prisma.$disconnect();
  });

  it('intent: PENDING row, server-generated staging key, S3-enforced 5 MB range, deferred staging cleanup', async () => {
    const intent = await service.createIntent(avatarOf(staff.cook), staff.cook);
    const row = await status(intent.uploadId);
    expect(row).toMatchObject({ kind: 'AVATAR', targetId: staff.cook.id, requestedById: staff.cook.id, status: 'PENDING' });
    expect(row.stagingKey).toBe(`staging/avatar/${intent.uploadId}`);
    expect(intent.maxBytes).toBe(MAX_UPLOAD_BYTES);
    expect(storage.calls).toEqual([`presignUpload ${row.stagingKey} ${String(MAX_UPLOAD_BYTES)} 300`]);
    const cleanup = await prisma.imageCleanup.findFirstOrThrow({ where: { objectKey: row.stagingKey } });
    expect(cleanup).toMatchObject({ bucket: 'PRIVATE', reason: 'STAGING', doneAt: null });
    expect(cleanup.notBefore.getTime()).toBeGreaterThan(row.expiresAt.getTime());
    // Settle: expire it so later limit tests start clean.
    await prisma.imageUpload.update({ where: { id: intent.uploadId }, data: { status: 'EXPIRED', completedAt: new Date() } });
  });

  it('pending-upload limit holds under concurrency (exactly five of eight parallel intents succeed)', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => code(service.createIntent(avatarOf(staff.waiter), staff.waiter))),
    );
    expect(results.filter((c) => c === 200)).toHaveLength(MAX_PENDING_UPLOADS_PER_USER);
    expect(results.filter((c) => c === 429)).toHaveLength(3);
    await prisma.imageUpload.updateMany({
      where: { requestedById: staff.waiter.id, status: 'PENDING' },
      data: { status: 'EXPIRED', completedAt: new Date() },
    });
  });

  it('avatar: verified, re-encoded WebP without GPS lands in the PRIVATE bucket; public bucket untouched', async () => {
    const id = await staged(avatarOf(staff.cook), staff.cook, await jpegWithGps());
    const { image } = await service.confirm(avatarOf(staff.cook), id, staff.cook);
    const key = await avatarKey(staff.cook);
    expect(key).toMatch(new RegExp(`^avatars/${staff.cook.id}/[0-9a-f-]{36}\\.webp$`));
    expect(FINAL_KEY.test(key ?? '')).toBe(true);
    const object = storage.buckets.PRIVATE.get(key ?? '');
    expect(object?.contentType).toBe('image/webp');
    expect(object?.cacheControl).toBe('private, no-store');
    const meta = await sharp(object?.body).metadata();
    expect([meta.format, meta.width, meta.height, meta.exif]).toEqual(['webp', 512, 512, undefined]);
    expect(storage.buckets.PUBLIC.size).toBe(0);
    expect(image?.url).toContain(key);
    expect(image?.expiresAt).not.toBeNull();
    expect(await status(id)).toMatchObject({ status: 'CONFIRMED', finalKey: key, leaseToken: null });
    expect(audit.some((l) => l.startsWith('image_uploaded') && l.includes('source=jpeg') && !l.includes('http'))).toBe(true);
  });

  it('confirm is idempotent: a retry returns the same image and writes nothing new', async () => {
    const id = await staged(avatarOf(staff.waiter), staff.waiter, await png());
    const first = await service.confirm(avatarOf(staff.waiter), id, staff.waiter);
    const writes = storage.calls.filter((c) => c.startsWith('write')).length;
    const again = await service.confirm(avatarOf(staff.waiter), id, staff.waiter);
    expect(storage.calls.filter((c) => c.startsWith('write')).length).toBe(writes);
    expect(again.image?.url.split('?')[0]).toBe(first.image?.url.split('?')[0]);
  });

  it('dish and logo images are published to the PUBLIC bucket with immutable caching', async () => {
    const id = await staged(dish(), staff.owner, await webp());
    const { image } = await service.confirm(dish(), id, staff.owner);
    const key = await dishKey();
    expect(key).toMatch(new RegExp(`^dishes/${dishId}/`));
    expect(storage.buckets.PUBLIC.get(key ?? '')?.cacheControl).toBe('public, max-age=31536000, immutable');
    expect(image).toEqual({ url: `http://fake-s3.invalid/public/${key ?? ''}`, expiresAt: null });
    const logo = await staged(LOGO, staff.owner, await png(800, 300));
    await service.confirm(LOGO, logo, staff.owner);
    expect(await logoKey()).toMatch(/^branding\/logo\/[0-9a-f-]{36}\.webp$/);
    expect([...storage.buckets.PRIVATE.keys()].some((k) => k.startsWith('dishes/') || k.startsWith('branding/'))).toBe(false);
    // Restore the shared restaurant_test state (the logo is a singleton).
    await service.remove(LOGO, staff.owner);
    expect(await logoKey()).toBeNull();
  });

  it('replacement keeps the old image until the swap commits; the sweeper then deletes old and staging objects only', async () => {
    const first = await staged(dish(), staff.owner, await webp());
    await service.confirm(dish(), first, staff.owner);
    const oldKey = (await dishKey()) ?? '';
    const second = await staged(dish(), staff.owner, await jpegWithGps());
    expect(storage.buckets.PUBLIC.has(oldKey)).toBe(true); // still referenced and present before the confirm
    await service.confirm(dish(), second, staff.owner);
    const newKey = (await dishKey()) ?? '';
    expect(newKey).not.toBe(oldKey);
    await dueNow([oldKey, `staging/dish/${first}`, `staging/dish/${second}`]);
    await sweeper.sweep();
    expect(storage.buckets.PUBLIC.has(oldKey)).toBe(false);
    expect(storage.buckets.PUBLIC.has(newKey)).toBe(true);
    expect(storage.buckets.PRIVATE.has(`staging/dish/${second}`)).toBe(false);
  });

  it('concurrent replacements: exactly one wins, the other gets 409 and its object is cleaned up', async () => {
    const a = await staged(avatarOf(staff.owner), staff.owner, await png(400, 400));
    const b = await staged(avatarOf(staff.owner), staff.owner, await webp(400, 400));
    const results = await Promise.all([
      code(service.confirm(avatarOf(staff.owner), a, staff.owner)),
      code(service.confirm(avatarOf(staff.owner), b, staff.owner)),
    ]);
    expect(results.sort()).toEqual([200, 409]);
    const winner = await avatarKey(staff.owner);
    const loserId = results[0] === 200 ? b : a;
    const loser = await status((await status(a)).finalKey === winner ? b : a);
    expect(loser.status).toBe('REJECTED');
    expect(loser.outcomeCode).toBe('IMAGE_CHANGED');
    expect(loserId).toBeTruthy();
    await dueNow([loser.finalKey ?? '']);
    await sweeper.sweep();
    expect(storage.buckets.PRIVATE.has(loser.finalKey ?? '')).toBe(false);
    expect(storage.buckets.PRIVATE.has(winner ?? '')).toBe(true);
  });

  it('removal is idempotent and the object is deleted only after it is no longer referenced', async () => {
    const id = await staged(avatarOf(staff.waiter), staff.waiter, await png());
    await service.confirm(avatarOf(staff.waiter), id, staff.waiter);
    const key = (await avatarKey(staff.waiter)) ?? '';
    await service.remove(avatarOf(staff.waiter), staff.waiter);
    expect(await avatarKey(staff.waiter)).toBeNull();
    await service.remove(avatarOf(staff.waiter), staff.waiter);
    await dueNow([key]);
    await sweeper.sweep();
    expect(storage.buckets.PRIVATE.has(key)).toBe(false);
    expect(audit.filter((l) => l.startsWith('image_removed'))).toHaveLength(1);
  });

  it('a confirm after a concurrent removal fails with 409 instead of resurrecting an image', async () => {
    const first = await staged(avatarOf(staff.cook), staff.cook, await png());
    await service.confirm(avatarOf(staff.cook), first, staff.cook);
    const pending = await staged(avatarOf(staff.cook), staff.cook, await webp());
    await service.remove(avatarOf(staff.cook), staff.cook);
    expect(await code(service.confirm(avatarOf(staff.cook), pending, staff.cook))).toBe(409);
    expect(await avatarKey(staff.cook)).toBeNull();
  });

  it('IDOR: another user, another kind or another target can never confirm an upload (404)', async () => {
    const id = await staged(avatarOf(staff.owner), staff.owner, await png());
    expect(await code(service.confirm(avatarOf(staff.cook), id, staff.cook))).toBe(404);
    expect(await code(service.confirm({ kind: 'AVATAR', targetId: staff.owner.id }, id, staff.cook))).toBe(404);
    expect(await code(service.confirm(dish(), id, staff.owner))).toBe(404);
    expect(await code(service.confirm(avatarOf(staff.owner), randomUUID(), staff.owner))).toBe(404);
    expect((await status(id)).status).toBe('PENDING');
  });

  it('rejects SVG and oversized uploads terminally; a missing file stays retryable', async () => {
    const svg = await staged(avatarOf(staff.waiter), staff.waiter, SVG);
    expect(await code(service.confirm(avatarOf(staff.waiter), svg, staff.waiter))).toBe(422);
    expect(await status(svg)).toMatchObject({ status: 'REJECTED', outcomeCode: 'UNSUPPORTED_FORMAT', finalKey: null });
    expect(storage.calls.some((c) => c.startsWith('write'))).toBe(false);

    const big = await staged(avatarOf(staff.waiter), staff.waiter, await png());
    storage.sizeOverride.set(`staging/avatar/${big}`, MAX_UPLOAD_BYTES + 1);
    expect(await code(service.confirm(avatarOf(staff.waiter), big, staff.waiter))).toBe(422);
    expect((await status(big)).outcomeCode).toBe('TOO_LARGE');

    const intent = await service.createIntent(avatarOf(staff.waiter), staff.waiter);
    expect(await code(service.confirm(avatarOf(staff.waiter), intent.uploadId, staff.waiter))).toBe(422);
    expect(await status(intent.uploadId)).toMatchObject({ status: 'PENDING', leaseToken: null });
    storage.put('PRIVATE', intent.upload.fields.key ?? '', await png());
    expect(await code(service.confirm(avatarOf(staff.waiter), intent.uploadId, staff.waiter))).toBe(200);
  });

  it('crash recovery: a live lease blocks (409); an expired lease is taken over and the upload completes', async () => {
    const id = await staged(avatarOf(staff.owner), staff.owner, await png());
    await prisma.imageUpload.update({
      where: { id },
      data: { status: 'PROCESSING', leaseToken: randomUUID(), leaseUntil: new Date(Date.now() + 60_000), attempts: 1 },
    });
    expect(await code(service.confirm(avatarOf(staff.owner), id, staff.owner))).toBe(409);
    await prisma.imageUpload.update({ where: { id }, data: { leaseUntil: new Date(Date.now() - 1000) } });
    expect(await code(service.confirm(avatarOf(staff.owner), id, staff.owner))).toBe(200);
    expect(await status(id)).toMatchObject({ status: 'CONFIRMED', attempts: 2 });
  });

  it('a storage write failure answers 503, keeps the old image and leaves the upload retryable', async () => {
    const before = await avatarKey(staff.owner);
    const id = await staged(avatarOf(staff.owner), staff.owner, await png());
    storage.failWrites = 1;
    expect(await code(service.confirm(avatarOf(staff.owner), id, staff.owner))).toBe(503);
    expect(await avatarKey(staff.owner)).toBe(before);
    expect(await status(id)).toMatchObject({ status: 'PENDING', leaseToken: null });
    expect(await code(service.confirm(avatarOf(staff.owner), id, staff.owner))).toBe(200);
    expect(await avatarKey(staff.owner)).not.toBe(before);
  });

  it('sweeper never deletes a referenced key, retries failures with backoff and is safe with two replicas', async () => {
    await service.confirm(avatarOf(staff.owner), await staged(avatarOf(staff.owner), staff.owner, await png()), staff.owner);
    const live = (await avatarKey(staff.owner)) ?? '';
    expect(FINAL_KEY.test(live)).toBe(true);
    storage.put('PRIVATE', live, Buffer.from('x'));
    await prisma.imageCleanup.create({ data: { bucket: 'PRIVATE', objectKey: live, reason: 'REPLACED', notBefore: new Date(0) } });
    // Several unreferenced objects, two replicas sweeping in parallel, the first delete failing once.
    const orphans = Array.from({ length: 6 }, () => `avatars/${staff.waiter.id}/${randomUUID()}.webp`);
    for (const key of orphans) {
      storage.put('PRIVATE', key, Buffer.from('y'));
      await prisma.imageCleanup.create({ data: { bucket: 'PRIVATE', objectKey: key, reason: 'REMOVED', notBefore: new Date(0) } });
    }
    storage.failRemoveOnce.add(orphans[0] ?? '');
    const other = new ImageCleanupSweeper(db, config, storage);
    const [r1, r2] = await Promise.all([sweeper.sweep(), other.sweep()]);
    expect(storage.buckets.PRIVATE.has(live)).toBe(true);
    expect(r1.skippedReferenced + r2.skippedReferenced).toBeGreaterThanOrEqual(1);
    expect(r1.failed + r2.failed).toBeGreaterThanOrEqual(1);
    const removeCalls = storage.calls.filter((c) => orphans.some((k) => c === `remove PRIVATE ${k}`));
    expect(removeCalls).toHaveLength(orphans.length); // each orphan attempted exactly once across both replicas
    const failedRow = await prisma.imageCleanup.findFirstOrThrow({ where: { objectKey: { in: orphans }, doneAt: null } });
    expect(failedRow.notBefore.getTime()).toBeGreaterThan(Date.now());
    await dueNow([failedRow.objectKey]);
    await sweeper.sweep();
    expect(orphans.filter((k) => storage.buckets.PRIVATE.has(k))).toEqual([]);
    expect(await prisma.imageCleanup.count({ where: { objectKey: { in: orphans }, doneAt: null } })).toBe(0);
  });

  it('expiry: an abandoned upload past its confirm window is EXPIRED by the sweeper and confirm answers 410', async () => {
    const id = await staged(avatarOf(staff.cook), staff.cook, await png());
    await prisma.imageUpload.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 60 * 60_000) } });
    const result = await sweeper.sweep();
    expect(result.expired).toBeGreaterThanOrEqual(1);
    expect(await status(id)).toMatchObject({ status: 'EXPIRED', outcomeCode: 'EXPIRED' });
    expect(await code(service.confirm(avatarOf(staff.cook), id, staff.cook))).toBe(410);
  });

  it('privileges: no DELETE on upload/cleanup rows, no INSERT/DELETE on settings, purge function executable', async () => {
    const denied = async (run: () => Promise<unknown>) => {
      try {
        await run();
        return 'allowed';
      } catch (error: unknown) {
        return JSON.stringify(error).includes('42501') || String(error).includes('permission denied') ? 'denied' : 'other';
      }
    };
    expect(await denied(() => db.$executeRaw`DELETE FROM image_uploads WHERE false`)).toBe('denied');
    expect(await denied(() => db.$executeRaw`DELETE FROM image_cleanup WHERE false`)).toBe('denied');
    expect(await denied(() => db.$executeRaw`DELETE FROM restaurant_settings WHERE false`)).toBe('denied');
    expect(await denied(() => db.$executeRaw`INSERT INTO restaurant_settings (id) VALUES (2)`)).toBe('denied');
    expect(await prisma.restaurantSettings.count()).toBe(1);
    const purged = await prisma.$queryRaw<{ n: number }[]>`SELECT purge_image_records() AS n`;
    expect(typeof purged[0]?.n).toBe('number');
  });

  it('disabled mode: no storage -> 503 on uploads, null URLs, no AWS call', async () => {
    const disabled = new ImageUploadsService(db, null);
    expect(disabled.enabled).toBe(false);
    expect(await code(disabled.createIntent(avatarOf(staff.cook), staff.cook))).toBe(503);
    expect(await code(disabled.remove(avatarOf(staff.cook), staff.cook))).toBe(503);
    expect(disabled.publicUrl('dishes/x/y.webp')).toBeNull();
    expect(await disabled.privateView('avatars/x/y.webp')).toBeNull();
    expect((await new ImageCleanupSweeper(db, config, null).sweep()).deleted).toBe(0);
  });
});
