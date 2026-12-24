/**
 * Reviewed schema contract (F02 Gate C maintenance, human-approved 2026-12-01, R2/R3).
 *
 * APPLICATION_TABLES — every table the approved migrations create (besides Prisma's _prisma_migrations).
 *
 * CHECK_CONSTRAINTS — the FINAL state of every hand-written CHECK constraint after all approved migrations:
 *   - `source` is the reviewed expression text, copied verbatim (whitespace collapsed) from the LAST migration
 *     that adds the constraint (`migration`). It is the authority. scripts/db/check-contract.spec.ts verifies
 *     offline that every source appears in that migration, that no later migration drops or renames it, and
 *     that every CHECK added by any migration is listed here (adds, replacements, renames and removals in a
 *     future migration therefore fail until this file is reviewed and updated in the same change).
 *   - `canonical` is PostgreSQL 17's own deparsed form (pg_get_constraintdef). It is NOT trusted on its own:
 *     the disposable schema-check suite re-deparses each `source` inside a rolled-back transaction and requires
 *     the result to equal `canonical`, then requires the freshly migrated database AND restaurant_dev to match
 *     `canonical` exactly (names, tables, definitions, convalidated = true).
 */

export const APPLICATION_TABLES = [
  'users',
  'staff_setup_tokens',
  'staff_sessions',
  'restaurant_tables',
  'menu_categories',
  'menu_items',
  'ingredients',
  'recipe_ingredients',
  'orders',
  'order_items',
  'order_ingredient_requirements',
  'inventory_movements',
  'payments',
  'stock_alerts',
  'notification_outbox',
] as const;

export interface CheckConstraintContract {
  table: (typeof APPLICATION_TABLES)[number];
  name: string;
  migration: string;
  source: string;
  canonical: string;
}

export const CHECK_CONSTRAINTS: readonly CheckConstraintContract[] = [
  {
    table: 'ingredients',
    name: 'ingredients_minimum_non_negative_chk',
    migration: '20261116145432_init_schema',
    source: `"minimum_stock" >= 0`,
    canonical: `CHECK ((minimum_stock >= (0)::numeric))`,
  },
  {
    table: 'ingredients',
    name: 'ingredients_name_key_normalised_chk',
    migration: '20261116153418_name_key_builtin_lower',
    source: `"name_key" = lower(btrim("name") COLLATE "pg_c_utf8")`,
    canonical: `CHECK (((name_key)::text = lower((btrim((name)::text) COLLATE pg_c_utf8))))`,
  },
  {
    table: 'ingredients',
    name: 'ingredients_name_not_blank_chk',
    migration: '20261116145432_init_schema',
    source: `length(btrim("name")) > 0`,
    canonical: `CHECK ((length(btrim((name)::text)) > 0))`,
  },
  {
    table: 'ingredients',
    name: 'ingredients_stock_non_negative_chk',
    migration: '20261116145432_init_schema',
    source: `"stock_quantity" >= 0`,
    canonical: `CHECK ((stock_quantity >= (0)::numeric))`,
  },
  {
    table: 'inventory_movements',
    name: 'inventory_movements_balance_non_negative_chk',
    migration: '20261116145432_init_schema',
    source: `"balance_after" >= 0`,
    canonical: `CHECK ((balance_after >= (0)::numeric))`,
  },
  {
    table: 'inventory_movements',
    name: 'inventory_movements_delta_non_zero_chk',
    migration: '20261116145432_init_schema',
    source: `"quantity_delta" <> 0`,
    canonical: `CHECK ((quantity_delta <> (0)::numeric))`,
  },
  {
    table: 'inventory_movements',
    name: 'inventory_movements_reason_required_chk',
    migration: '20261116145432_init_schema',
    source: `"type" NOT IN ('ADJUSTMENT', 'WASTE') OR ("reason" IS NOT NULL AND length(btrim("reason")) > 0)`,
    canonical: `CHECK (((type <> ALL (ARRAY['ADJUSTMENT'::inventory_movement_type, 'WASTE'::inventory_movement_type])) OR ((reason IS NOT NULL) AND (length(btrim((reason)::text)) > 0))))`,
  },
  {
    table: 'inventory_movements',
    name: 'inventory_movements_sign_by_type_chk',
    migration: '20261116145432_init_schema',
    source: `("type" IN ('INITIAL_STOCK', 'STOCK_IN') AND "quantity_delta" > 0) OR ("type" IN ('STOCK_OUT', 'WASTE') AND "quantity_delta" < 0) OR "type" = 'ADJUSTMENT'`,
    canonical: `CHECK ((((type = ANY (ARRAY['INITIAL_STOCK'::inventory_movement_type, 'STOCK_IN'::inventory_movement_type])) AND (quantity_delta > (0)::numeric)) OR ((type = ANY (ARRAY['STOCK_OUT'::inventory_movement_type, 'WASTE'::inventory_movement_type])) AND (quantity_delta < (0)::numeric)) OR (type = 'ADJUSTMENT'::inventory_movement_type)))`,
  },
  {
    table: 'inventory_movements',
    name: 'inventory_movements_stock_out_order_chk',
    migration: '20261116145432_init_schema',
    source: `("type" = 'STOCK_OUT') = ("order_id" IS NOT NULL)`,
    canonical: `CHECK (((type = 'STOCK_OUT'::inventory_movement_type) = (order_id IS NOT NULL)))`,
  },
  {
    table: 'inventory_movements',
    name: 'inventory_movements_unit_cost_chk',
    migration: '20261116145432_init_schema',
    source: `"unit_cost" IS NULL OR ("unit_cost" >= 0 AND "type" IN ('INITIAL_STOCK', 'STOCK_IN'))`,
    canonical: `CHECK (((unit_cost IS NULL) OR ((unit_cost >= (0)::numeric) AND (type = ANY (ARRAY['INITIAL_STOCK'::inventory_movement_type, 'STOCK_IN'::inventory_movement_type])))))`,
  },
  {
    table: 'menu_categories',
    name: 'menu_categories_name_key_normalised_chk',
    migration: '20261116153418_name_key_builtin_lower',
    source: `"name_key" = lower(btrim("name") COLLATE "pg_c_utf8")`,
    canonical: `CHECK (((name_key)::text = lower((btrim((name)::text) COLLATE pg_c_utf8))))`,
  },
  {
    table: 'menu_categories',
    name: 'menu_categories_name_not_blank_chk',
    migration: '20261116145432_init_schema',
    source: `length(btrim("name")) > 0`,
    canonical: `CHECK ((length(btrim((name)::text)) > 0))`,
  },
  {
    table: 'menu_items',
    name: 'menu_items_name_key_normalised_chk',
    migration: '20261116153418_name_key_builtin_lower',
    source: `"name_key" = lower(btrim("name") COLLATE "pg_c_utf8")`,
    canonical: `CHECK (((name_key)::text = lower((btrim((name)::text) COLLATE pg_c_utf8))))`,
  },
  {
    table: 'menu_items',
    name: 'menu_items_name_not_blank_chk',
    migration: '20261116145432_init_schema',
    source: `length(btrim("name")) > 0`,
    canonical: `CHECK ((length(btrim((name)::text)) > 0))`,
  },
  {
    table: 'menu_items',
    name: 'menu_items_price_non_negative_chk',
    migration: '20261116145432_init_schema',
    source: `"price" >= 0`,
    canonical: `CHECK ((price >= (0)::numeric))`,
  },
  {
    table: 'order_ingredient_requirements',
    name: 'order_ingredient_requirements_quantity_positive_chk',
    migration: '20261116145432_init_schema',
    source: `"required_quantity" > 0`,
    canonical: `CHECK ((required_quantity > (0)::numeric))`,
  },
  {
    table: 'order_items',
    name: 'order_items_name_snapshot_not_blank_chk',
    migration: '20261116145432_init_schema',
    source: `length(btrim("name_snapshot")) > 0`,
    canonical: `CHECK ((length(btrim((name_snapshot)::text)) > 0))`,
  },
  {
    table: 'order_items',
    name: 'order_items_quantity_positive_chk',
    migration: '20261116145432_init_schema',
    source: `"quantity" > 0`,
    canonical: `CHECK ((quantity > 0))`,
  },
  {
    table: 'order_items',
    name: 'order_items_unit_price_non_negative_chk',
    migration: '20261116145432_init_schema',
    source: `"unit_price_snapshot" >= 0`,
    canonical: `CHECK ((unit_price_snapshot >= (0)::numeric))`,
  },
  {
    table: 'orders',
    name: 'orders_accepted_pair_chk',
    migration: '20261116145432_init_schema',
    source: `("accepted_at" IS NULL) = ("accepted_by_id" IS NULL)`,
    canonical: `CHECK (((accepted_at IS NULL) = (accepted_by_id IS NULL)))`,
  },
  {
    table: 'orders',
    name: 'orders_accepted_state_chk',
    migration: '20261116145432_init_schema',
    source: `"status" NOT IN ('PREPARING', 'READY', 'SERVED') OR ("accepted_at" IS NOT NULL AND "inventory_deducted_at" IS NOT NULL)`,
    canonical: `CHECK (((status <> ALL (ARRAY['PREPARING'::order_status, 'READY'::order_status, 'SERVED'::order_status])) OR ((accepted_at IS NOT NULL) AND (inventory_deducted_at IS NOT NULL))))`,
  },
  {
    table: 'orders',
    name: 'orders_cancel_fields_chk',
    migration: '20261116145432_init_schema',
    source: `("cancelled_by_id" IS NULL AND "cancel_reason" IS NULL) OR "cancelled_at" IS NOT NULL`,
    canonical: `CHECK ((((cancelled_by_id IS NULL) AND (cancel_reason IS NULL)) OR (cancelled_at IS NOT NULL)))`,
  },
  {
    table: 'orders',
    name: 'orders_cancelled_state_chk',
    migration: '20261116145432_init_schema',
    source: `("status" = 'CANCELLED') = ("cancelled_at" IS NOT NULL)`,
    canonical: `CHECK (((status = 'CANCELLED'::order_status) = (cancelled_at IS NOT NULL)))`,
  },
  {
    table: 'orders',
    name: 'orders_pending_not_accepted_chk',
    migration: '20261116145432_init_schema',
    source: `"status" <> 'PENDING' OR ("accepted_at" IS NULL AND "inventory_deducted_at" IS NULL)`,
    canonical: `CHECK (((status <> 'PENDING'::order_status) OR ((accepted_at IS NULL) AND (inventory_deducted_at IS NULL))))`,
  },
  {
    table: 'orders',
    name: 'orders_ready_pair_chk',
    migration: '20261116145432_init_schema',
    source: `("ready_at" IS NULL) = ("ready_by_id" IS NULL)`,
    canonical: `CHECK (((ready_at IS NULL) = (ready_by_id IS NULL)))`,
  },
  {
    table: 'orders',
    name: 'orders_ready_state_chk',
    migration: '20261116145432_init_schema',
    source: `"status" NOT IN ('READY', 'SERVED') OR "ready_at" IS NOT NULL`,
    canonical: `CHECK (((status <> ALL (ARRAY['READY'::order_status, 'SERVED'::order_status])) OR (ready_at IS NOT NULL)))`,
  },
  {
    table: 'orders',
    name: 'orders_served_pair_chk',
    migration: '20261116145432_init_schema',
    source: `("served_at" IS NULL) = ("served_by_id" IS NULL)`,
    canonical: `CHECK (((served_at IS NULL) = (served_by_id IS NULL)))`,
  },
  {
    table: 'orders',
    name: 'orders_served_state_chk',
    migration: '20261116145432_init_schema',
    source: `"status" <> 'SERVED' OR "served_at" IS NOT NULL`,
    canonical: `CHECK (((status <> 'SERVED'::order_status) OR (served_at IS NOT NULL)))`,
  },
  {
    table: 'orders',
    name: 'orders_subtotal_non_negative_chk',
    migration: '20261116145432_init_schema',
    source: `"subtotal" >= 0`,
    canonical: `CHECK ((subtotal >= (0)::numeric))`,
  },
  {
    table: 'orders',
    name: 'orders_version_non_negative_chk',
    migration: '20261116145432_init_schema',
    source: `"version" >= 0`,
    canonical: `CHECK ((version >= 0))`,
  },
  {
    table: 'payments',
    name: 'payments_discount_range_chk',
    migration: '20261116145432_init_schema',
    source: `"discount_amount" >= 0 AND "discount_amount" <= "subtotal"`,
    canonical: `CHECK (((discount_amount >= (0)::numeric) AND (discount_amount <= subtotal)))`,
  },
  {
    table: 'payments',
    name: 'payments_subtotal_non_negative_chk',
    migration: '20261116145432_init_schema',
    source: `"subtotal" >= 0`,
    canonical: `CHECK ((subtotal >= (0)::numeric))`,
  },
  {
    table: 'payments',
    name: 'payments_total_consistent_chk',
    migration: '20261116145432_init_schema',
    source: `"total_amount" = "subtotal" - "discount_amount"`,
    canonical: `CHECK ((total_amount = (subtotal - discount_amount)))`,
  },
  {
    table: 'recipe_ingredients',
    name: 'recipe_ingredients_quantity_positive_chk',
    migration: '20261116145432_init_schema',
    source: `"quantity_per_dish" > 0`,
    canonical: `CHECK ((quantity_per_dish > (0)::numeric))`,
  },
  {
    table: 'restaurant_tables',
    name: 'restaurant_tables_label_not_blank_chk',
    migration: '20261116145432_init_schema',
    source: `"label" IS NULL OR length(btrim("label")) > 0`,
    canonical: `CHECK (((label IS NULL) OR (length(btrim((label)::text)) > 0)))`,
  },
  {
    table: 'restaurant_tables',
    name: 'restaurant_tables_number_positive_chk',
    migration: '20261116145432_init_schema',
    source: `"number" > 0`,
    canonical: `CHECK ((number > 0))`,
  },
  {
    table: 'staff_sessions',
    name: 'staff_sessions_expiry_after_creation_chk',
    migration: '20261120100000_staff_sessions',
    source: `"expires_at" > "created_at"`,
    canonical: `CHECK ((expires_at > created_at))`,
  },
  {
    table: 'staff_sessions',
    name: 'staff_sessions_last_seen_after_creation_chk',
    migration: '20261120100000_staff_sessions',
    source: `"last_seen_at" >= "created_at"`,
    canonical: `CHECK ((last_seen_at >= created_at))`,
  },
  {
    table: 'staff_sessions',
    name: 'staff_sessions_revoked_after_creation_chk',
    migration: '20261120100000_staff_sessions',
    source: `"revoked_at" IS NULL OR "revoked_at" >= "created_at"`,
    canonical: `CHECK (((revoked_at IS NULL) OR (revoked_at >= created_at)))`,
  },
  {
    table: 'staff_sessions',
    name: 'staff_sessions_token_hash_format_chk',
    migration: '20261120100000_staff_sessions',
    source: `"token_hash" ~ '^[0-9a-f]{64}$'`,
    canonical: `CHECK (((token_hash)::text ~ '^[0-9a-f]{64}$'::text))`,
  },
  {
    table: 'staff_setup_tokens',
    name: 'staff_setup_tokens_expiry_chk',
    migration: '20261116145432_init_schema',
    source: `"expires_at" > "created_at"`,
    canonical: `CHECK ((expires_at > created_at))`,
  },
  {
    table: 'staff_setup_tokens',
    name: 'staff_setup_tokens_used_after_created_chk',
    migration: '20261116145432_init_schema',
    source: `"used_at" IS NULL OR "used_at" >= "created_at"`,
    canonical: `CHECK (((used_at IS NULL) OR (used_at >= created_at)))`,
  },
  {
    table: 'users',
    name: 'users_active_requires_setup_chk',
    migration: '20261116145432_init_schema',
    source: `NOT "is_active" OR ("password_hash" IS NOT NULL AND "activated_at" IS NOT NULL)`,
    canonical: `CHECK (((NOT is_active) OR ((password_hash IS NOT NULL) AND (activated_at IS NOT NULL))))`,
  },
  {
    table: 'users',
    name: 'users_email_normalised_chk',
    migration: '20261116145432_init_schema',
    source: `"email" = lower(btrim("email")) AND position('@' IN "email") > 1`,
    canonical: `CHECK ((((email)::text = lower(btrim((email)::text))) AND (POSITION(('@'::text) IN (email)) > 1)))`,
  },
  {
    table: 'users',
    name: 'users_full_name_not_blank_chk',
    migration: '20261116145432_init_schema',
    source: `length(btrim("full_name")) > 0`,
    canonical: `CHECK ((length(btrim((full_name)::text)) > 0))`,
  },
  // F08 (migration 20261210120000_f08_stock_version_idempotency, approved 2026-12-10). The canonical forms are the
  // expected PostgreSQL 17 deparse; they were re-verified against the migration sources by the schema-check deparse
  // probe at F08 Gate 2 (executed 2026-12-16: confirmed on PostgreSQL 17.12, npm run test:db:schema-check 10/10 PASS;
  // historical evidence, docs/implementation-plan.txt PHASE 08).
  {
    table: 'ingredients',
    name: 'ingredients_stock_version_non_negative_chk',
    migration: '20261210120000_f08_stock_version_idempotency',
    source: `"stock_version" >= 0`,
    canonical: `CHECK ((stock_version >= 0))`,
  },
  {
    table: 'inventory_movements',
    name: 'inventory_movements_idempotency_pair_chk',
    migration: '20261210120000_f08_stock_version_idempotency',
    source: `("idempotency_key" IS NULL) = ("request_hash" IS NULL)`,
    canonical: `CHECK (((idempotency_key IS NULL) = (request_hash IS NULL)))`,
  },
  {
    table: 'inventory_movements',
    name: 'inventory_movements_request_hash_format_chk',
    migration: '20261210120000_f08_stock_version_idempotency',
    source: `"request_hash" IS NULL OR "request_hash" ~ '^[0-9a-f]{64}$'`,
    canonical: `CHECK (((request_hash IS NULL) OR (request_hash ~ '^[0-9a-f]{64}$'::text)))`,
  },
  // F17 (migration 20261224120000_f17_stock_alerts_outbox, approved 2026-12-24). The canonical forms are the expected
  // PostgreSQL 17 deparse; the schema-check deparse probe verifies them at Gate 2 (NOT YET RUN).
  {
    table: 'stock_alerts',
    name: 'stock_alerts_open_key_state_chk',
    migration: '20261224120000_f17_stock_alerts_outbox',
    source: `("resolved_at" IS NULL AND "open_key" IS NOT NULL AND "open_key" = "ingredient_id") OR ("resolved_at" IS NOT NULL AND "open_key" IS NULL)`,
    canonical: `CHECK ((((resolved_at IS NULL) AND (open_key IS NOT NULL) AND (open_key = ingredient_id)) OR ((resolved_at IS NOT NULL) AND (open_key IS NULL))))`,
  },
  {
    table: 'stock_alerts',
    name: 'stock_alerts_resolution_pair_chk',
    migration: '20261224120000_f17_stock_alerts_outbox',
    source: `("resolved_at" IS NULL) = ("resolution" IS NULL)`,
    canonical: `CHECK (((resolved_at IS NULL) = (resolution IS NULL)))`,
  },
  {
    table: 'stock_alerts',
    name: 'stock_alerts_read_pair_chk',
    migration: '20261224120000_f17_stock_alerts_outbox',
    source: `("read_at" IS NULL) = ("read_by_id" IS NULL)`,
    canonical: `CHECK (((read_at IS NULL) = (read_by_id IS NULL)))`,
  },
  {
    table: 'stock_alerts',
    name: 'stock_alerts_version_positive_chk',
    migration: '20261224120000_f17_stock_alerts_outbox',
    source: `"version" > 0`,
    canonical: `CHECK ((version > 0))`,
  },
  {
    table: 'notification_outbox',
    name: 'notification_outbox_attempts_non_negative_chk',
    migration: '20261224120000_f17_stock_alerts_outbox',
    source: `"attempts" >= 0`,
    canonical: `CHECK ((attempts >= 0))`,
  },
  {
    table: 'notification_outbox',
    name: 'notification_outbox_published_pair_chk',
    migration: '20261224120000_f17_stock_alerts_outbox',
    source: `("status" = 'PUBLISHED') = ("published_at" IS NOT NULL)`,
    canonical: `CHECK (((status = 'PUBLISHED'::notification_outbox_status) = (published_at IS NOT NULL)))`,
  },
  {
    table: 'notification_outbox',
    name: 'notification_outbox_lease_pair_chk',
    migration: '20261224120000_f17_stock_alerts_outbox',
    source: `("lease_token" IS NULL) = ("lease_until" IS NULL)`,
    canonical: `CHECK (((lease_token IS NULL) = (lease_until IS NULL)))`,
  },
  {
    table: 'notification_outbox',
    name: 'notification_outbox_lease_pending_chk',
    migration: '20261224120000_f17_stock_alerts_outbox',
    source: `"lease_token" IS NULL OR "status" = 'PENDING'`,
    canonical: `CHECK (((lease_token IS NULL) OR (status = 'PENDING'::notification_outbox_status)))`,
  },
  {
    table: 'notification_outbox',
    name: 'notification_outbox_outcome_format_chk',
    migration: '20261224120000_f17_stock_alerts_outbox',
    source: `"last_outcome_code" IS NULL OR "last_outcome_code" ~ '^[A-Za-z0-9_]{1,64}$'`,
    canonical: `CHECK (((last_outcome_code IS NULL) OR ((last_outcome_code)::text ~ '^[A-Za-z0-9_]{1,64}$'::text)))`,
  },
];
