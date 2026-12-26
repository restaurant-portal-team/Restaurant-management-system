-- =============================================================================
-- F08 inventory adjustments (human-approved 2026-12-10, A2 Option 1). PostgreSQL 17.
--
-- Adds an optimistic stock version to ingredients and persistent idempotency columns to inventory_movements:
--   * ingredients.stock_version BIGINT NOT NULL DEFAULT 0 (non-negative): incremented in the same transaction as every
--     stock mutation and every change that affects a stock-operation preview (unit, minimum stock, archive status).
--   * inventory_movements.idempotency_key UUID NULL UNIQUE and request_hash CHAR(64) NULL (lowercase hex SHA-256 of the
--     canonical validated request): both NULL for existing and non-F08 movements, both present for F08 movements.
--
-- Safety:
--   * Additive only: no existing column, constraint, index or data is changed or dropped; no GRANT/REVOKE. Existing
--     table privileges cover the new columns; inventory_movements stays append-only for restaurant_app (Gate E1).
--   * One explicit transaction with local lock and statement timeouts; any failure rolls back everything.
--   * Locking and scanning impact (not guaranteed to be brief): ALTER TABLE takes ACCESS EXCLUSIVE locks on both tables
--     until COMMIT; ADD COLUMN with a constant default does not rewrite the table (PostgreSQL 11+), but CREATE UNIQUE
--     INDEX scans inventory_movements and blocks writes to it, and each ADD CONSTRAINT ... CHECK scans its table to
--     validate existing rows. Duration grows with table size; lock_timeout (5s) aborts instead of waiting indefinitely.
--   * Apply ONLY through the separately approved, guarded execution procedure (shadow dry run first).
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ===== BEGIN PRISMA-GENERATED (prisma migrate diff --from-schema <F07 schema> --to-schema <F08 schema>) =====

-- AlterTable
ALTER TABLE "ingredients" ADD COLUMN     "stock_version" BIGINT NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "inventory_movements" ADD COLUMN     "idempotency_key" UUID,
ADD COLUMN     "request_hash" CHAR(64);

-- CreateIndex
CREATE UNIQUE INDEX "inventory_movements_idempotency_key_key" ON "inventory_movements"("idempotency_key");
-- ===== END PRISMA-GENERATED =====

-- ===== BEGIN HAND-WRITTEN CHECK CONSTRAINTS (not tracked by Prisma) =====

ALTER TABLE "ingredients"
  ADD CONSTRAINT "ingredients_stock_version_non_negative_chk"
    CHECK ("stock_version" >= 0);

ALTER TABLE "inventory_movements"
  ADD CONSTRAINT "inventory_movements_idempotency_pair_chk"
    CHECK (("idempotency_key" IS NULL) = ("request_hash" IS NULL)),
  ADD CONSTRAINT "inventory_movements_request_hash_format_chk"
    CHECK ("request_hash" IS NULL OR "request_hash" ~ '^[0-9a-f]{64}$');

-- ===== END HAND-WRITTEN CHECK CONSTRAINTS =====

COMMIT;
