-- =============================================================================
-- F17 low-stock alerts and transactional email outbox (human-approved 2026-12-24). PostgreSQL 17.
--
--   * stock_alerts: one row per low-stock episode of an ingredient. open_key = ingredient_id while the episode is open
--     and NULL once resolved, so its unique index allows at most one open episode per ingredient.
--   * notification_outbox: business email events written in the same transaction as the stock change. One row per
--     episode and severity; the id is the durable event id. No recipient address, ingredient name or stock is stored.
--
-- Safety:
--   * Additive only: three enums and two new, empty tables. No existing table, column, constraint or row is changed and
--     there is no privilege statement here. The default privileges give restaurant_app full DML on new tables, so the
--     DELETE privilege must be revoked by the human right after deployment, BEFORE the API is started
--     (procedure: docs/implementation-plan.txt, F17 Gate 2).
--   * One explicit transaction with local lock and statement timeouts; any failure rolls back everything.
--   * Locking: the foreign keys take SHARE ROW EXCLUSIVE locks on ingredients and users until COMMIT (writes to both
--     wait); the new tables are empty, so validation is immediate. lock_timeout (5s) aborts instead of waiting.
--   * Apply ONLY through the separately approved, guarded execution procedure (shadow dry run first).
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ===== BEGIN PRISMA-GENERATED (prisma migrate diff --from-schema <F16 schema> --to-schema <F17 schema>) =====

-- CreateEnum
CREATE TYPE "stock_alert_severity" AS ENUM ('LOW_STOCK', 'OUT_OF_STOCK');

-- CreateEnum
CREATE TYPE "stock_alert_resolution" AS ENUM ('STOCK_RECOVERED', 'MINIMUM_CHANGED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "notification_outbox_status" AS ENUM ('PENDING', 'PUBLISHED', 'SUPERSEDED', 'FAILED');

-- CreateTable
CREATE TABLE "stock_alerts" (
    "id" UUID NOT NULL,
    "ingredient_id" UUID NOT NULL,
    "open_key" UUID,
    "severity" "stock_alert_severity" NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "opened_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "severity_changed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "read_at" TIMESTAMPTZ(6),
    "read_by_id" UUID,
    "resolved_at" TIMESTAMPTZ(6),
    "resolution" "stock_alert_resolution",

    CONSTRAINT "stock_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_outbox" (
    "id" UUID NOT NULL,
    "alert_id" UUID NOT NULL,
    "severity" "stock_alert_severity" NOT NULL,
    "status" "notification_outbox_status" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "activated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "available_at" TIMESTAMPTZ(6) NOT NULL,
    "lease_token" UUID,
    "lease_until" TIMESTAMPTZ(6),
    "last_outcome_code" VARCHAR(64),
    "published_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "stock_alerts_open_key_key" ON "stock_alerts"("open_key");

-- CreateIndex
CREATE INDEX "stock_alerts_ingredient_id_opened_at_idx" ON "stock_alerts"("ingredient_id", "opened_at");

-- CreateIndex
CREATE INDEX "stock_alerts_read_by_id_idx" ON "stock_alerts"("read_by_id");

-- CreateIndex
CREATE INDEX "notification_outbox_status_available_at_idx" ON "notification_outbox"("status", "available_at");

-- CreateIndex
CREATE UNIQUE INDEX "notification_outbox_alert_id_severity_key" ON "notification_outbox"("alert_id", "severity");

-- AddForeignKey
ALTER TABLE "stock_alerts" ADD CONSTRAINT "stock_alerts_ingredient_id_fkey" FOREIGN KEY ("ingredient_id") REFERENCES "ingredients"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_alerts" ADD CONSTRAINT "stock_alerts_read_by_id_fkey" FOREIGN KEY ("read_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "notification_outbox" ADD CONSTRAINT "notification_outbox_alert_id_fkey" FOREIGN KEY ("alert_id") REFERENCES "stock_alerts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- ===== END PRISMA-GENERATED =====

-- ===== BEGIN HAND-WRITTEN CHECK CONSTRAINTS (not tracked by Prisma) =====

ALTER TABLE "stock_alerts"
  ADD CONSTRAINT "stock_alerts_open_key_state_chk"
    CHECK (("resolved_at" IS NULL AND "open_key" IS NOT NULL AND "open_key" = "ingredient_id") OR ("resolved_at" IS NOT NULL AND "open_key" IS NULL)),
  ADD CONSTRAINT "stock_alerts_resolution_pair_chk"
    CHECK (("resolved_at" IS NULL) = ("resolution" IS NULL)),
  ADD CONSTRAINT "stock_alerts_read_pair_chk"
    CHECK (("read_at" IS NULL) = ("read_by_id" IS NULL)),
  ADD CONSTRAINT "stock_alerts_version_positive_chk"
    CHECK ("version" > 0);

ALTER TABLE "notification_outbox"
  ADD CONSTRAINT "notification_outbox_attempts_non_negative_chk"
    CHECK ("attempts" >= 0),
  ADD CONSTRAINT "notification_outbox_published_pair_chk"
    CHECK (("status" = 'PUBLISHED') = ("published_at" IS NOT NULL)),
  ADD CONSTRAINT "notification_outbox_lease_pair_chk"
    CHECK (("lease_token" IS NULL) = ("lease_until" IS NULL)),
  ADD CONSTRAINT "notification_outbox_lease_pending_chk"
    CHECK ("lease_token" IS NULL OR "status" = 'PENDING'),
  ADD CONSTRAINT "notification_outbox_outcome_format_chk"
    CHECK ("last_outcome_code" IS NULL OR "last_outcome_code" ~ '^[A-Za-z0-9_]{1,64}$');

-- ===== END HAND-WRITTEN CHECK CONSTRAINTS =====

COMMIT;
