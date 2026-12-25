-- =============================================================================
-- Maintenance Phase 2: remove the obsolete e-mail outbox (human-approved 2026-12-25, Decision 1 Option B).
-- PostgreSQL 17.
--
--   * notification_outbox held only delivery state for the removed Lambda/SQS/SES e-mail integration (no recipient,
--     address, name or stock). No application code reads or writes it since Maintenance Phase 2.
--   * stock_alerts and every other table, row and privilege stay unchanged. Historical migrations are not modified.
--
-- Safety:
--   * Back up the database and export notification_outbox (data only) outside the repository BEFORE applying, and
--     verify both (procedure: docs/implementation-plan.txt, MAINTENANCE PHASE 2).
--   * No CASCADE: DROP ... RESTRICT fails, and the whole transaction rolls back, if any other object depends on the
--     table or the enum. The table's own indexes, CHECK constraints, foreign key and grants go with it.
--   * One explicit transaction with local lock and statement timeouts. Dropping the foreign key briefly locks
--     stock_alerts; lock_timeout (5s) aborts instead of waiting.
--   * Rollback: a reverse migration with the original F17 DDL for this table and enum, the REVOKE DELETE, then a
--     restore of the export (see the plan).
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- DropForeignKey
ALTER TABLE "notification_outbox" DROP CONSTRAINT "notification_outbox_alert_id_fkey";

-- DropTable
DROP TABLE "notification_outbox" RESTRICT;

-- DropEnum
DROP TYPE "notification_outbox_status" RESTRICT;

COMMIT;
