-- =============================================================================
-- Maintenance Phase 3: S3 image management and staff profiles (human-approved 2026-12-25, Gate 1 D1-D7). PostgreSQL 17.
--
--   * users.avatar_key / menu_items.image_key: object keys only (never URLs or image bytes); NULL = no image.
--     menu_items.image_url (legacy, unused) is kept unchanged.
--   * image_uploads: one row per browser upload (intent -> confirm); processing lease with fencing token.
--   * image_cleanup: objects waiting for deletion; several rows may be outstanding for one image.
--   * restaurant_settings: singleton (id = 1) holding the restaurant logo key; its only row is created here.
--   * purge_image_records(): bounded retention (finished rows older than 30 days, at most 1000 per table per call)
--     without giving the runtime role DELETE on either table (SECURITY DEFINER, fixed search_path, no parameters).
--
-- Safety:
--   * Additive only: three enums, three new tables, four nullable columns, CHECK constraints, one function. No
--     existing column, constraint or row is changed or removed.
--   * Privileges (decision D6, approved exception to the no-privilege-statement rule): the runtime role
--     restaurant_app loses DELETE on image_uploads and image_cleanup and INSERT/DELETE on restaurant_settings; the
--     purge function is executable by restaurant_app only (EXECUTE revoked from PUBLIC).
--   * One explicit transaction with local lock and statement timeouts; any failure rolls back everything.
--   * Locking: ADD COLUMN (nullable, no default) and the new CHECKs take brief ACCESS EXCLUSIVE locks on users and
--     menu_items; every existing row has NULL keys, so validation is a quick scan. lock_timeout aborts instead of waiting.
--   * Rollback (if ever needed, separately approved): drop the function, the three tables and enums and the four
--     columns; verified backups are taken before any restaurant_dev deployment.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ===== BEGIN PRISMA-GENERATED (prisma migrate diff --from-schema <MP2 schema> --to-schema <MP3 schema>) =====

-- CreateEnum
CREATE TYPE "image_kind" AS ENUM ('DISH', 'AVATAR', 'LOGO');

-- CreateEnum
CREATE TYPE "image_upload_status" AS ENUM ('PENDING', 'PROCESSING', 'CONFIRMED', 'REJECTED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "image_bucket" AS ENUM ('PUBLIC', 'PRIVATE');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "avatar_key" VARCHAR(200),
ADD COLUMN     "avatar_updated_at" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "menu_items" ADD COLUMN     "image_key" VARCHAR(200),
ADD COLUMN     "image_updated_at" TIMESTAMPTZ(6);

-- CreateTable
CREATE TABLE "image_uploads" (
    "id" UUID NOT NULL,
    "kind" "image_kind" NOT NULL,
    "target_id" UUID,
    "requested_by_id" UUID NOT NULL,
    "staging_key" VARCHAR(200) NOT NULL,
    "base_key" VARCHAR(200),
    "final_key" VARCHAR(200),
    "status" "image_upload_status" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lease_token" UUID,
    "lease_until" TIMESTAMPTZ(6),
    "outcome_code" VARCHAR(64),
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "image_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "image_cleanup" (
    "id" UUID NOT NULL,
    "bucket" "image_bucket" NOT NULL,
    "object_key" VARCHAR(200) NOT NULL,
    "reason" VARCHAR(32) NOT NULL,
    "not_before" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lease_token" UUID,
    "lease_until" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "done_at" TIMESTAMPTZ(6),

    CONSTRAINT "image_cleanup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "restaurant_settings" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "logo_key" VARCHAR(200),
    "logo_updated_at" TIMESTAMPTZ(6),
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "restaurant_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "image_uploads_staging_key_key" ON "image_uploads"("staging_key");

-- CreateIndex
CREATE INDEX "image_uploads_requested_by_id_status_idx" ON "image_uploads"("requested_by_id", "status");

-- CreateIndex
CREATE INDEX "image_uploads_status_expires_at_idx" ON "image_uploads"("status", "expires_at");

-- CreateIndex
CREATE INDEX "image_cleanup_done_at_not_before_idx" ON "image_cleanup"("done_at", "not_before");

-- CreateIndex
CREATE INDEX "image_cleanup_object_key_idx" ON "image_cleanup"("object_key");

-- AddForeignKey
ALTER TABLE "image_uploads" ADD CONSTRAINT "image_uploads_requested_by_id_fkey" FOREIGN KEY ("requested_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- ===== END PRISMA-GENERATED =====

-- ===== BEGIN HAND-WRITTEN CHECK CONSTRAINTS (not tracked by Prisma) =====

ALTER TABLE "users"
  ADD CONSTRAINT "users_avatar_key_format_chk"
    CHECK ("avatar_key" IS NULL OR "avatar_key" ~ ('^avatars/' || "id"::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$'));

ALTER TABLE "menu_items"
  ADD CONSTRAINT "menu_items_image_key_format_chk"
    CHECK ("image_key" IS NULL OR "image_key" ~ ('^dishes/' || "id"::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$'));

ALTER TABLE "image_uploads"
  ADD CONSTRAINT "image_uploads_target_kind_chk"
    CHECK (("kind" = 'LOGO') = ("target_id" IS NULL)),
  ADD CONSTRAINT "image_uploads_staging_key_chk"
    CHECK (("kind" = 'DISH' AND "staging_key" = 'staging/dish/' || "id"::text) OR ("kind" = 'AVATAR' AND "staging_key" = 'staging/avatar/' || "id"::text) OR ("kind" = 'LOGO' AND "staging_key" = 'staging/logo/' || "id"::text)),
  ADD CONSTRAINT "image_uploads_final_key_format_chk"
    CHECK ("final_key" IS NULL OR "final_key" ~ '^(dishes/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/|avatars/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/|branding/logo/)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$'),
  ADD CONSTRAINT "image_uploads_lease_pair_chk"
    CHECK (("lease_token" IS NULL) = ("lease_until" IS NULL)),
  ADD CONSTRAINT "image_uploads_lease_processing_chk"
    CHECK ("lease_token" IS NULL OR "status" = 'PROCESSING'),
  ADD CONSTRAINT "image_uploads_completed_pair_chk"
    CHECK (("status" IN ('CONFIRMED', 'REJECTED', 'EXPIRED')) = ("completed_at" IS NOT NULL)),
  ADD CONSTRAINT "image_uploads_attempts_range_chk"
    CHECK ("attempts" >= 0 AND "attempts" <= 10),
  ADD CONSTRAINT "image_uploads_outcome_format_chk"
    CHECK ("outcome_code" IS NULL OR "outcome_code" ~ '^[A-Z0-9_]{1,64}$');

ALTER TABLE "image_cleanup"
  ADD CONSTRAINT "image_cleanup_object_key_format_chk"
    CHECK ("object_key" ~ '^(staging/(dish|avatar|logo)/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(dishes/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/|avatars/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/|branding/logo/)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp)$'),
  ADD CONSTRAINT "image_cleanup_bucket_prefix_chk"
    CHECK (("bucket" = 'PUBLIC') = ("object_key" ~ '^(dishes|branding)/')),
  ADD CONSTRAINT "image_cleanup_lease_pair_chk"
    CHECK (("lease_token" IS NULL) = ("lease_until" IS NULL)),
  ADD CONSTRAINT "image_cleanup_done_unleased_chk"
    CHECK ("done_at" IS NULL OR "lease_token" IS NULL),
  ADD CONSTRAINT "image_cleanup_attempts_non_negative_chk"
    CHECK ("attempts" >= 0),
  ADD CONSTRAINT "image_cleanup_reason_format_chk"
    CHECK ("reason" ~ '^[A-Z_]{1,32}$');

ALTER TABLE "restaurant_settings"
  ADD CONSTRAINT "restaurant_settings_singleton_chk"
    CHECK ("id" = 1),
  ADD CONSTRAINT "restaurant_settings_logo_key_format_chk"
    CHECK ("logo_key" IS NULL OR "logo_key" ~ '^branding/logo/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$');

-- ===== END HAND-WRITTEN CHECK CONSTRAINTS =====

-- ===== BEGIN APPROVED SINGLETON ROW, RETENTION FUNCTION AND PRIVILEGES (decision D6) =====

INSERT INTO "restaurant_settings" ("id") VALUES (1);

CREATE FUNCTION "purge_image_records"() RETURNS integer
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
AS $purge$
  WITH uploads AS (
    DELETE FROM public.image_uploads
     WHERE id IN (SELECT id FROM public.image_uploads
                   WHERE status IN ('CONFIRMED', 'REJECTED', 'EXPIRED')
                     AND completed_at < now() - interval '30 days'
                   ORDER BY completed_at LIMIT 1000)
    RETURNING 1
  ), cleanup AS (
    DELETE FROM public.image_cleanup
     WHERE id IN (SELECT id FROM public.image_cleanup
                   WHERE done_at < now() - interval '30 days'
                   ORDER BY done_at LIMIT 1000)
    RETURNING 1
  )
  SELECT ((SELECT count(*) FROM uploads) + (SELECT count(*) FROM cleanup))::integer
$purge$;

REVOKE ALL ON FUNCTION "purge_image_records"() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "purge_image_records"() TO restaurant_app;
REVOKE DELETE ON TABLE "image_uploads", "image_cleanup" FROM restaurant_app;
REVOKE INSERT, DELETE ON TABLE "restaurant_settings" FROM restaurant_app;

-- ===== END APPROVED SINGLETON ROW, RETENTION FUNCTION AND PRIVILEGES =====

COMMIT;
