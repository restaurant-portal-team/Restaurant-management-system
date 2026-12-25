/**
 * SM-TIME-01 Gate D: exact correction matrix and pure decision rules (D1, human-approved 2026-12-25).
 *
 * Root cause: before Gate B every PrismaPg write sent UTC wall-clock text without an offset to sessions whose TimeZone
 * was Asia/Karachi, so each JavaScript-valued timestamp was stored exactly 5 hours early. Database-generated values
 * (now(), CURRENT_TIMESTAMP defaults) were stored correctly.
 *
 * A value is corrected only with positive evidence for THAT value; everything else is ALIGNED (left as is, evidence that
 * it is already correct) or EXCLUDED (left as is, reported for separate approval). No value is ever guessed.
 *
 * Rules (all arithmetic in exact integer microseconds, never through JavaScript Date):
 *   S (co-temporal shift): the row's UUIDv7 id embeds its creation instant (ms). Every listed column has only
 *     JavaScript write paths (write-path inventory 2026-12-25). value - anchor within -5 h +/- TOLERANCE is explained
 *     only by the 5-hour shift of a JavaScript value written within TOLERANCE of the row's creation -> CORRECT.
 *     value - anchor within +/- TOLERANCE -> ALIGNED (written correctly, e.g. database now()) ONLY for creation
 *     columns (written in the creating INSERT); for a later-written column it is AMBIGUOUS (a correct value written at
 *     creation, or a shifted value written about 5 h after creation) -> EXCLUDED.
 *   D (exact derived duration): the code computes the column from the same JavaScript instant as a base column of the
 *     same row (staff setup token expiry = createdAt + 24 h; first outbox availability = activatedAt + 2 min). The
 *     value is decided like its base only when value - base equals the duration EXACTLY (microseconds).
 *   Anything else (no UUIDv7 anchor, outside both windows, base not decided) -> EXCLUDED with the reason.
 *   Row guard: if the corrected row would break a timestamp invariant that held before, the whole row is EXCLUDED.
 *
 * Ordering checks are supporting evidence only (row guard); UUIDv7 evidence is used only together with the verified
 * write-path provenance recorded below.
 *
 * Manifest format 2 (Gate F2, human-approved 2026-12-25) adds two narrow per-column rules, tried ONLY when rule S finds
 * the value outside both windows. Their evidence is the UUIDv7 instant of a RELATED row: generated from the JavaScript
 * clock in true UTC, it was never affected by the session time zone defect.
 *   L (linked same-transaction event): the code writes this column with the same JavaScript instant (within
 *     milliseconds) as it creates a related row (verified write path, recorded in link.label). value + 5 h within
 *     LINK_WINDOW of a related UUIDv7 instant and value itself NOT within the window of any -> CORRECT; value within the
 *     window and value + 5 h not -> ALIGNED; otherwise EXCLUDED.
 *   B (enforced lifecycle bracket): the status machine forces this write strictly after the lower event and strictly
 *     before the upper event (both related UUIDv7 instants). value before the lower event (impossible if correct) and
 *     value + 5 h strictly inside -> CORRECT; value inside and value + 5 h not -> ALIGNED; otherwise EXCLUDED.
 * Format-1 manifests keep the original matrix (link/bracket fields stripped) and rules, so the applied restaurant_test
 * manifests verify and roll back exactly as approved.
 */

export const MANIFEST_FORMAT_V1 = 'rmp-smtime-01-manifest/1';
export const MANIFEST_FORMAT = 'rmp-smtime-01-manifest/2';
export type RuleVersion = 1 | 2;
export const versionOf = (format: string): RuleVersion => {
  if (format === MANIFEST_FORMAT_V1) return 1;
  if (format === MANIFEST_FORMAT) return 2;
  throw new Error('Unknown manifest format.');
};
export const SHIFT_US = 5n * 3_600_000_000n; // exactly 5 hours
export const TOLERANCE_US = 2n * 60_000_000n; // 2 minutes (Phase A tolerance)
export const SETUP_TOKEN_TTL_US = 24n * 3_600_000_000n; // src/staff/setup-token.ts SETUP_TOKEN_TTL_MS
export const EMAIL_DELAY_US = 2n * 60_000_000n; // former EMAIL_DELAY_MS of stock-alert-sync (removed in Maintenance Phase 2)
export const LINK_WINDOW_US = 1_000_000n; // rule L: same transaction (observed 3-11 ms)

export type Decision = 'CORRECT' | 'ALIGNED' | 'EXCLUDED';

export interface ColumnSpec {
  column: string;
  /** Recorded write paths (provenance) of this column. */
  source: string;
  /** Written only by the creating INSERT (so value ~ anchor proves a correct value). */
  creation?: true;
  /** Optional exact-duration rule (rule D), tried when rule S does not decide. */
  derived?: { base: string; durationUs: bigint; label: string };
  /** Rule L (format 2): SQL over alias t returning the related UUIDv7 instants (µs) written in the same transaction. */
  link?: { refs: string; label: string };
  /** Rule B (format 2): SQL scalars over alias t (µs) of the enforced earlier and later lifecycle events. */
  bracket?: { lower: string; upper: string; label: string };
}

export interface TableSpec {
  table: string;
  /** Primary-key columns in key order (all uuid). */
  pk: readonly string[];
  /** SQL expression (over alias t, and p for the parent) giving the uuid whose UUIDv7 instant anchors the row. */
  anchor: { expression: string; join?: string; label: string };
  columns: readonly ColumnSpec[];
  /** Timestamp invariants: [earlier, later, strict]. Checked before and after correction (row guard). */
  invariants: readonly (readonly [string, string, boolean])[];
  constraints: string;
}

const JS = 'Prisma JavaScript value (pre-Gate-B shifted)';
/** UUIDv7 creation instant (µs) of a uuid expression, NULL for other versions. Fixed SQL text, never input. */
const u7 = (x: string) => `(CASE WHEN substr(${x}::text, 15, 1) = '7' THEN ('x' || substr(replace(${x}::text, '-', ''), 1, 12))::bit(48)::bigint * 1000 END)`;
const STOCK_OUT_OF_ORDER = `SELECT ${u7('m.id')} FROM inventory_movements m WHERE m.order_id = t.id AND m.type = 'STOCK_OUT'`;
const PAYMENT_OF_ORDER = `SELECT ${u7('p.id')} FROM payments p WHERE p.order_id = t.id`;
const ORDER_BRACKET = {
  lower: `SELECT max(${u7('m.id')}) FROM inventory_movements m WHERE m.order_id = t.id AND m.type = 'STOCK_OUT'`,
  upper: `SELECT min(${u7('p.id')}) FROM payments p WHERE p.order_id = t.id`,
};
const RECIPE_BRACKET = {
  lower: `SELECT ${u7('t.menu_item_id')}`,
  upper: `SELECT min(${u7('o.id')}) FROM orders o JOIN order_items oi ON oi.order_id = o.id
           JOIN order_ingredient_requirements r ON r.order_id = o.id
           WHERE oi.menu_item_id = t.menu_item_id AND r.ingredient_id = t.ingredient_id`,
  label: 'after the parent menu item was created (FK) and before the first order that consumed this recipe line ' +
    '(OrdersService reads the recipe into order_ingredient_requirements at order creation)',
};

/** The exact allowlist: tables, keys, columns, rules, provenance, invariants. Order is the manifest order. */
export const MATRIX: readonly TableSpec[] = [
  {
    table: 'users',
    pk: ['id'],
    anchor: { expression: 't.id', label: 'own UUIDv7' },
    columns: [
      { column: 'created_at', creation: true, source: `${JS}: StaffService createdAt=now; test fixtures (Prisma default); bootstrap-owner now() (DB)` },
      { column: 'updated_at', source: `${JS}: @updatedAt / explicit now; bootstrap-owner now() (DB)` },
      { column: 'activated_at', source: `${JS}: StaffService setup completion now; f05 fixture new Date(); bootstrap-owner now() (DB)` },
      { column: 'deactivated_at', source: `${JS}: StaffService deactivate now` },
    ],
    invariants: [['created_at', 'activated_at', false], ['created_at', 'deactivated_at', false]],
    constraints: 'users_active_requires_password_chk (activated_at NOT NULL when active; NULLs never touched)',
  },
  {
    table: 'staff_setup_tokens',
    pk: ['id'],
    anchor: { expression: 't.id', label: 'own UUIDv7' },
    columns: [
      { column: 'created_at', creation: true, source: `${JS}: StaffService createdAt=now (explicit)` },
      {
        column: 'expires_at',
        source: `${JS}: StaffService now + SETUP_TOKEN_TTL_MS; invalidation sets now; tests explicit dates`,
        derived: { base: 'created_at', durationUs: SETUP_TOKEN_TTL_US, label: 'created_at + 24 h exactly' },
      },
      { column: 'used_at', source: `${JS}: StaffService setup completion now` },
    ],
    invariants: [['created_at', 'expires_at', true], ['created_at', 'used_at', false]],
    constraints: 'staff_setup_tokens_expiry_chk (expires_at > created_at), staff_setup_tokens_used_after_created_chk',
  },
  {
    table: 'staff_sessions',
    pk: ['id'],
    anchor: { expression: 't.id', label: 'own UUIDv7' },
    columns: [
      { column: 'created_at', creation: true, source: `${JS}: SessionService createdAt=now (explicit)` },
      { column: 'last_seen_at', source: `${JS}: SessionService create/touch now` },
      { column: 'expires_at', source: `${JS}: SessionService now + absolute TTL` },
      { column: 'revoked_at', source: `${JS}: SessionService/StaffService revoke now` },
    ],
    invariants: [['created_at', 'expires_at', true], ['created_at', 'last_seen_at', false], ['created_at', 'revoked_at', false]],
    constraints: 'staff_sessions_expiry_after_creation_chk, _last_seen_after_creation_chk, _revoked_after_creation_chk',
  },
  {
    table: 'restaurant_tables',
    pk: ['id'],
    anchor: { expression: 't.id', label: 'own UUIDv7' },
    columns: [
      { column: 'created_at', creation: true, source: `${JS}: Prisma default` },
      { column: 'updated_at', source: `${JS}: @updatedAt` },
      { column: 'ordering_token_rotated_at', source: `${JS}: TablesService issuedAt; f06 test now() (DB) then service` },
    ],
    invariants: [['created_at', 'updated_at', false], ['created_at', 'ordering_token_rotated_at', false]],
    constraints: 'none on timestamps',
  },
  {
    table: 'menu_categories',
    pk: ['id'],
    anchor: { expression: 't.id', label: 'own UUIDv7' },
    columns: [
      { column: 'created_at', creation: true, source: `${JS}: Prisma default` },
      { column: 'updated_at', source: `${JS}: @updatedAt` },
    ],
    invariants: [['created_at', 'updated_at', false]],
    constraints: 'none on timestamps',
  },
  {
    table: 'menu_items',
    pk: ['id'],
    anchor: { expression: 't.id', label: 'own UUIDv7' },
    columns: [
      { column: 'created_at', creation: true, source: `${JS}: Prisma default` },
      { column: 'updated_at', source: `${JS}: @updatedAt` },
    ],
    invariants: [['created_at', 'updated_at', false]],
    constraints: 'none on timestamps',
  },
  {
    table: 'ingredients',
    pk: ['id'],
    anchor: { expression: 't.id', label: 'own UUIDv7' },
    columns: [
      { column: 'created_at', creation: true, source: `${JS}: Prisma default` },
      {
        column: 'updated_at',
        source: `${JS}: @updatedAt`,
        link: {
          refs: `SELECT ${u7('m.id')} FROM inventory_movements m WHERE m.ingredient_id = t.id`,
          label: 'ingredient.update (@updatedAt) and inventoryMovement.create in one transaction (InventoryService adjust, ' +
            'KitchenService accept)',
        },
      },
    ],
    invariants: [['created_at', 'updated_at', false]],
    constraints: 'none on timestamps',
  },
  {
    table: 'recipe_ingredients',
    pk: ['menu_item_id', 'ingredient_id'],
    anchor: { expression: 'p.id', join: 'JOIN menu_items p ON p.id = t.menu_item_id', label: 'parent menu_items UUIDv7' },
    columns: [
      { column: 'created_at', creation: true, source: `${JS}: Prisma default (RecipesService replacement)`, bracket: RECIPE_BRACKET },
      { column: 'updated_at', source: `${JS}: @updatedAt`, bracket: RECIPE_BRACKET },
    ],
    invariants: [['created_at', 'updated_at', false]],
    constraints: 'none on timestamps',
  },
  {
    table: 'orders',
    pk: ['id'],
    anchor: { expression: 't.id', label: 'own UUIDv7' },
    columns: [
      { column: 'created_at', creation: true, source: `${JS}: Prisma default; f06 test raw INSERT default (DB, gen_random_uuid ids)` },
      {
        column: 'updated_at',
        source: `${JS}: @updatedAt; f06 test now() (DB)`,
        link: { refs: PAYMENT_OF_ORDER, label: 'order.update (PAID, @updatedAt) and payment.create in one BillingService transaction' },
      },
      {
        column: 'accepted_at',
        source: `${JS}: KitchenService now; tests explicit dates`,
        link: { refs: STOCK_OUT_OF_ORDER, label: 'STOCK_OUT movements created, then acceptedAt = now, in one KitchenService transaction' },
      },
      {
        column: 'ready_at',
        source: `${JS}: KitchenService new Date(); tests explicit dates`,
        bracket: { ...ORDER_BRACKET, label: 'READY only from PREPARING (after the STOCK_OUT of acceptance); payment only when SERVED' },
      },
      {
        column: 'served_at',
        source: `${JS}: WaiterService new Date(); tests explicit dates`,
        bracket: { ...ORDER_BRACKET, label: 'SERVED only from READY (after acceptance); payment only when SERVED' },
      },
      { column: 'cancelled_at', source: `${JS}: tests explicit dates (no current src writer)` },
      {
        column: 'inventory_deducted_at',
        source: `${JS}: KitchenService now`,
        link: { refs: STOCK_OUT_OF_ORDER, label: 'same instant as acceptedAt, after the STOCK_OUT movements, one transaction' },
      },
    ],
    invariants: [
      ['created_at', 'accepted_at', false], ['accepted_at', 'ready_at', false], ['ready_at', 'served_at', false],
      ['created_at', 'cancelled_at', false], ['created_at', 'inventory_deducted_at', false],
    ],
    constraints: 'orders_*_pair_chk / _state_chk (NULL-ness only; NULLs never touched)',
  },
  {
    table: 'order_items',
    pk: ['id'],
    anchor: { expression: 't.id', label: 'own UUIDv7' },
    columns: [{ column: 'created_at', creation: true, source: `${JS}: Prisma default (nested create)` }],
    invariants: [],
    constraints: 'none on timestamps',
  },
  {
    table: 'order_ingredient_requirements',
    pk: ['order_id', 'ingredient_id'],
    anchor: { expression: 'p.id', join: 'JOIN orders p ON p.id = t.order_id', label: 'parent orders UUIDv7' },
    columns: [{ column: 'created_at', creation: true, source: `${JS}: Prisma default (order creation)` }],
    invariants: [],
    constraints: 'none on timestamps',
  },
  {
    table: 'inventory_movements',
    pk: ['id'],
    anchor: { expression: 't.id', label: 'own UUIDv7' },
    columns: [{ column: 'created_at', creation: true, source: `${JS}: Prisma default (append-only; UPDATE/DELETE denied to restaurant_app)` }],
    invariants: [],
    constraints: 'append-only for restaurant_app (privileges, not triggers); corrected only by restaurant_migrator',
  },
  {
    table: 'stock_alerts',
    pk: ['id'],
    anchor: { expression: 't.id', label: 'own UUIDv7' },
    columns: [
      { column: 'opened_at', creation: true, source: `${JS}: stock-alert-sync now` },
      {
        column: 'severity_changed_at',
        source: `${JS}: stock-alert-sync now`,
        link: {
          refs: `SELECT ${u7('o.id')} FROM notification_outbox o WHERE o.alert_id = t.id AND o.activated_at = t.severity_changed_at`,
          label: 'severityChangedAt = now and the outbox event (activatedAt = the same now, exact) created in one transaction',
        },
      },
      { column: 'read_at', source: `${JS}: StockAlertsService new Date()` },
      {
        column: 'resolved_at',
        source: `${JS}: stock-alert-sync now; f17 test new Date()`,
        link: {
          refs: `SELECT ${u7('m.id')} FROM inventory_movements m WHERE m.ingredient_id = t.ingredient_id`,
          label: 'syncStockAlerts runs after inventoryMovement.create in the same InventoryService/KitchenService transaction',
        },
      },
    ],
    invariants: [['opened_at', 'severity_changed_at', false], ['opened_at', 'read_at', false], ['opened_at', 'resolved_at', false]],
    constraints: 'stock_alerts_open_state_chk, _resolution_pair_chk, _read_pair_chk (NULL-ness only)',
  },
  {
    table: 'notification_outbox',
    pk: ['id'],
    anchor: { expression: 't.id', label: 'own UUIDv7' },
    columns: [
      { column: 'created_at', creation: true, source: `${JS}: Prisma default` },
      { column: 'activated_at', source: `${JS}: stock-alert-sync now` },
      {
        column: 'available_at',
        source: `${JS}: stock-alert-sync now + EMAIL_DELAY_MS; relay retry Date.now() + backoff; f17 test new Date(0)`,
        derived: { base: 'activated_at', durationUs: EMAIL_DELAY_US, label: 'activated_at + 2 min exactly' },
      },
      { column: 'lease_until', source: `${JS}: relay claim bound parameter; f17 test new Date()` },
      { column: 'published_at', source: `${JS}: relay new Date()` },
    ],
    invariants: [['created_at', 'published_at', false]],
    constraints: 'notification_outbox_published_pair_chk, _lease_pair_chk, _lease_pending_chk (NULL-ness only)',
  },
  {
    table: 'payments',
    pk: ['id'],
    anchor: { expression: 't.id', label: 'own UUIDv7' },
    columns: [
      { column: 'created_at', creation: true, source: `${JS}: Prisma default` },
      { column: 'paid_at', source: `${JS}: BillingService new Date(); tests explicit dates` },
    ],
    invariants: [],
    constraints: 'none on timestamps (UPDATE/DELETE restricted for restaurant_app)',
  },
];

const IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Manifest timestamp text: PostgreSQL to_char(... AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'). */
export const TS_TEXT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
export const TS_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

export function tableSpec(table: string): TableSpec {
  const spec = MATRIX.find((s) => s.table === table);
  if (spec === undefined) throw new Error('Table is not in the SM-TIME-01 allowlist.');
  return spec;
}

/** Validated, quoted identifier from the allowlist only. */
export function ident(name: string, allowed: readonly string[]): string {
  if (!IDENTIFIER.test(name) || !allowed.includes(name)) throw new Error('Identifier is not in the SM-TIME-01 allowlist.');
  return `"${name}"`;
}

/** The matrix a format hashes: format 1 = the original D1 matrix (rule L/B fields stripped). */
export function matrixFor(version: RuleVersion): readonly TableSpec[] {
  if (version === 2) return MATRIX;
  return MATRIX.map((s) => ({
    ...s,
    columns: s.columns.map((c) => {
      const copy: ColumnSpec = { ...c };
      delete copy.link;
      delete copy.bracket;
      return copy;
    }),
  }));
}

export function columnNames(spec: TableSpec): string[] {
  return spec.columns.map((c) => c.column);
}

export interface Verdict {
  decision: Decision;
  reason: string;
}

/** Related-row evidence for rules L and B (format 2 only). */
export interface RelatedEvidence {
  refs: readonly bigint[];
  lower: bigint | null;
  upper: bigint | null;
}

/** Rule L / B for a value rule S left outside both windows (pure). */
export function decideRelated(valueUs: bigint, spec: ColumnSpec, evidence: RelatedEvidence): Verdict | null {
  const abs = (x: bigint) => (x < 0n ? -x : x);
  if (spec.link !== undefined) {
    const shifted = evidence.refs.some((r) => abs(valueUs + SHIFT_US - r) <= LINK_WINDOW_US);
    const already = evidence.refs.some((r) => abs(valueUs - r) <= LINK_WINDOW_US);
    if (shifted && !already) return { decision: 'CORRECT', reason: 'L_SHIFTED' };
    if (already && !shifted) return { decision: 'ALIGNED', reason: 'L_ALIGNED' };
    return { decision: 'EXCLUDED', reason: evidence.refs.length === 0 ? 'L_NO_RELATED_EVENT' : 'L_NOT_LINKED' };
  }
  if (spec.bracket !== undefined) {
    const { lower, upper } = evidence;
    if (lower === null || upper === null || lower >= upper) return { decision: 'EXCLUDED', reason: 'B_NO_BRACKET' };
    const inside = (x: bigint) => x > lower && x < upper;
    if (valueUs < lower && inside(valueUs + SHIFT_US)) return { decision: 'CORRECT', reason: 'B_SHIFTED' };
    if (inside(valueUs) && !inside(valueUs + SHIFT_US) && !inside(valueUs - SHIFT_US)) return { decision: 'ALIGNED', reason: 'B_ALIGNED' };
    if (inside(valueUs)) return { decision: 'EXCLUDED', reason: 'B_AMBIGUOUS' };
    return { decision: 'EXCLUDED', reason: 'B_OUTSIDE_BRACKET' };
  }
  return null;
}

/** Rule S / D (and L / B with evidence, format 2); `base` is the derived rule's base column verdict and value. */
export function decide(
  valueUs: bigint,
  anchorUs: bigint | null,
  spec: ColumnSpec,
  base?: { verdict: Verdict; valueUs: bigint | null },
  evidence?: RelatedEvidence,
): Verdict {
  const abs = (x: bigint) => (x < 0n ? -x : x);
  if (anchorUs !== null) {
    const delta = valueUs - anchorUs;
    if (abs(delta + SHIFT_US) <= TOLERANCE_US) return { decision: 'CORRECT', reason: 'S_SHIFTED' };
    if (abs(delta) <= TOLERANCE_US) {
      return spec.creation === true
        ? { decision: 'ALIGNED', reason: 'S_ALIGNED' }
        : { decision: 'EXCLUDED', reason: 'AMBIGUOUS_NEAR_CREATION' };
    }
  }
  if (spec.derived !== undefined && base !== undefined && base.valueUs !== null) {
    const exact = valueUs - base.valueUs === spec.derived.durationUs;
    if (exact && base.verdict.decision === 'CORRECT') return { decision: 'CORRECT', reason: 'D_SHIFTED' };
    if (exact && base.verdict.decision === 'ALIGNED') return { decision: 'ALIGNED', reason: 'D_ALIGNED' };
  }
  if (anchorUs === null) return { decision: 'EXCLUDED', reason: 'NO_UUIDV7_ANCHOR' };
  const related = evidence === undefined ? null : decideRelated(valueUs, spec, evidence);
  return related ?? { decision: 'EXCLUDED', reason: 'OUTSIDE_EVIDENCE_WINDOWS' };
}

/** Rows: column -> value (µs) or null. Returns true when a corrected row keeps every invariant that held before. */
export function rowKeepsInvariants(
  spec: TableSpec,
  before: Record<string, bigint | null>,
  after: Record<string, bigint | null>,
): boolean {
  const holds = (row: Record<string, bigint | null>, [a, b, strict]: readonly [string, string, boolean]) => {
    const x = row[a] ?? null;
    const y = row[b] ?? null;
    if (x === null || y === null) return true;
    return strict ? x < y : x <= y;
  };
  return spec.invariants.every((inv) => !holds(before, inv) || holds(after, inv));
}
