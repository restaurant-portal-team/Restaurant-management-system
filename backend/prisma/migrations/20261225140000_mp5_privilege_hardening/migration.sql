-- =============================================================================
-- Maintenance Phase 5: database privilege hardening (human-approved 2026-12-25, Gate 2 decisions D1-D8). PostgreSQL 17.
--
--   * Privileges only: no table, column, constraint, index, type, function body or row is created, changed or removed.
--   * Reproducible: every application object gets its exact runtime privileges here, so the migration chain alone
--     produces the approved state on a fresh database. Earlier hand-applied changes (F05 S6, F02 Gate E, F03 sessions,
--     F17 stock_alerts) are restated; S-F06-1, S-F07-1, S-F09-1, S-F16-1, S-MP5-1 and S-MP5-2 are closed.
--   * Exact: explicit column-level REVOKE ALL on every column, then table-level REVOKE ALL, then only the approved GRANTs.
--     Table lists are explicit; no schema-wide ALL TABLES form is used.
--   * Executed by the role that owns the schema objects (restaurant_migrator; the disposable schema-check role in a
--     schema-check database). Nothing names the owner, so the same file works for both. restaurant_app must exist.
--   * Deny by default (D4): future tables and sequences created by the executing role get no automatic privileges
--     for restaurant_app, and future functions are not executable by PUBLIC. Each later migration grants explicitly.
--   * Scope: these controls restrict the runtime role only; the owner, the migrator and superusers are not limited.
--   * One explicit transaction with local lock and statement timeouts; any failure rolls back everything.
--   * Rollback (separately approved): the reverse SQL recorded in docs/implementation-plan.txt (MAINTENANCE PHASE 5).
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ===== BEGIN APPROVED PRIVILEGE STATEMENTS (Maintenance Phase 5, D1-D8) =====

-- 0. Column-level reset: every column of every application table and of the history table, explicitly, so no
--    independent column grant can survive (the table-level REVOKE below is not relied on for this).
REVOKE ALL ("id", "full_name", "email", "password_hash", "role", "is_active", "activated_at", "deactivated_at", "created_by_id", "created_at", "updated_at", "avatar_key", "avatar_updated_at") ON TABLE "users" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "user_id", "token_hash", "expires_at", "used_at", "created_at") ON TABLE "staff_setup_tokens" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "user_id", "token_hash", "created_at", "last_seen_at", "expires_at", "revoked_at") ON TABLE "staff_sessions" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "number", "label", "is_active", "ordering_token_hash", "ordering_token_rotated_at", "created_at", "updated_at") ON TABLE "restaurant_tables" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "name", "name_key", "unit", "stock_quantity", "minimum_stock", "is_archived", "created_at", "updated_at", "stock_version") ON TABLE "ingredients" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "ingredient_id", "order_id", "type", "quantity_delta", "balance_after", "reason", "unit_cost", "actor_id", "created_at", "idempotency_key", "request_hash") ON TABLE "inventory_movements" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "name", "name_key", "sort_order", "is_active", "created_at", "updated_at") ON TABLE "menu_categories" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "category_id", "name", "name_key", "description", "price", "image_url", "is_available", "is_archived", "created_at", "updated_at", "image_key", "image_updated_at") ON TABLE "menu_items" FROM restaurant_app, PUBLIC;
REVOKE ALL ("menu_item_id", "ingredient_id", "quantity_per_dish", "created_at", "updated_at") ON TABLE "recipe_ingredients" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "order_number", "table_id", "status", "payment_status", "tracking_token_hash", "subtotal", "accepted_by_id", "accepted_at", "ready_by_id", "ready_at", "served_by_id", "served_at", "cancelled_by_id", "cancelled_at", "cancel_reason", "inventory_deducted_at", "version", "created_at", "updated_at") ON TABLE "orders" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "order_id", "menu_item_id", "name_snapshot", "unit_price_snapshot", "quantity", "instructions", "created_at") ON TABLE "order_items" FROM restaurant_app, PUBLIC;
REVOKE ALL ("order_id", "ingredient_id", "required_quantity", "created_at") ON TABLE "order_ingredient_requirements" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "order_id", "method", "subtotal", "discount_amount", "total_amount", "recorded_by_id", "paid_at", "note", "created_at") ON TABLE "payments" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "ingredient_id", "open_key", "severity", "version", "opened_at", "severity_changed_at", "read_at", "read_by_id", "resolved_at", "resolution") ON TABLE "stock_alerts" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "kind", "target_id", "requested_by_id", "staging_key", "base_key", "final_key", "status", "attempts", "lease_token", "lease_until", "outcome_code", "expires_at", "created_at", "completed_at") ON TABLE "image_uploads" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "bucket", "object_key", "reason", "not_before", "attempts", "lease_token", "lease_until", "created_at", "done_at") ON TABLE "image_cleanup" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "logo_key", "logo_updated_at", "updated_at") ON TABLE "restaurant_settings" FROM restaurant_app, PUBLIC;
REVOKE ALL ("id", "checksum", "finished_at", "migration_name", "logs", "rolled_back_at", "started_at", "applied_steps_count") ON TABLE "_prisma_migrations" FROM restaurant_app, PUBLIC;

-- 1. Reset: no runtime or PUBLIC privilege survives on any application object or on the Prisma history table.
REVOKE ALL ON TABLE "users", "staff_setup_tokens", "staff_sessions", "restaurant_tables", "ingredients", "inventory_movements", "menu_categories", "menu_items", "recipe_ingredients", "orders", "order_items", "order_ingredient_requirements", "payments", "stock_alerts", "image_uploads", "image_cleanup", "restaurant_settings" FROM restaurant_app, PUBLIC;
REVOKE ALL ON TABLE "_prisma_migrations" FROM restaurant_app, PUBLIC;
REVOKE ALL ON SEQUENCE "orders_order_number_seq" FROM restaurant_app, PUBLIC;
REVOKE ALL ON FUNCTION "purge_image_records"() FROM restaurant_app, PUBLIC;

-- 2. Lifecycle-managed records (D8) and master data without DELETE (S-F06-1, S-F07-1, S-F09-1).
GRANT SELECT, INSERT, UPDATE ON TABLE "users", "staff_setup_tokens", "staff_sessions", "stock_alerts", "image_uploads", "image_cleanup", "restaurant_tables", "ingredients", "menu_categories", "menu_items" TO restaurant_app;

-- 3. Settings singleton: read and update only (Maintenance Phase 3 D6).
GRANT SELECT, UPDATE ON TABLE "restaurant_settings" TO restaurant_app;

-- 4. Recipes: atomic replacement deletes and re-inserts lines; no UPDATE (D3).
GRANT SELECT, INSERT, DELETE ON TABLE "recipe_ingredients" TO restaurant_app;

-- 5. Financial and inventory records and order snapshots: append-only for the runtime role (S-F16-1, S-MP5-2).
GRANT SELECT, INSERT ON TABLE "payments", "inventory_movements", "order_items", "order_ingredient_requirements" TO restaurant_app;

-- 6. Orders: insert, read and lifecycle columns only (D2, S-MP5-1). id, order_number, table_id, tracking_token_hash,
--    subtotal and created_at cannot be changed by the runtime role.
GRANT SELECT, INSERT ON TABLE "orders" TO restaurant_app;
GRANT UPDATE ("status", "payment_status", "accepted_by_id", "accepted_at", "ready_by_id", "ready_at", "served_by_id", "served_at", "cancelled_by_id", "cancelled_at", "cancel_reason", "inventory_deducted_at", "version", "updated_at") ON TABLE "orders" TO restaurant_app;

-- 7. Order number sequence and the image retention function.
GRANT USAGE, SELECT ON SEQUENCE "orders_order_number_seq" TO restaurant_app;
GRANT EXECUTE ON FUNCTION "purge_image_records"() TO restaurant_app;

-- 8. Deny by default for objects the executing role creates later (D4, F02 S1).
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM restaurant_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM restaurant_app;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ===== END APPROVED PRIVILEGE STATEMENTS =====

COMMIT;
