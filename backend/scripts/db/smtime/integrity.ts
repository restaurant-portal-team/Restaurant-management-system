/**
 * SM-TIME-01 Gate D integrity verification (runs inside the caller's transaction; SELECT only).
 *
 * Per allowlisted table: row count, primary-key set digest, digest of every NON-timestamp column (jsonb, keys sorted),
 * NULL count per timestamp column, digest of (key, value) per timestamp column with an optional expected mapping.
 * Domain figures: payment sums and payment-order links, order/outbox/alert status counts, inventory movement
 * quantities and stock balances, ordering-invariant violations, notification eligibility. Only digests and aggregate
 * numbers leave the database.
 */
import { columnNames, ident, MATRIX, TS_FORMAT, tableSpec } from './matrix.ts';
import { pkSql, type Entry, type Queryable } from './manifest.ts';

export interface Snapshot {
  tables: Record<string, { rows: string; pk: string; other: string; nulls: Record<string, string> }>;
  domain: Record<string, string>;
  violations: Record<string, string>;
}

const digest = (expr: string, orderBy: string) =>
  `encode(sha256(convert_to(coalesce(string_agg(${expr}, ',' ORDER BY ${orderBy}), ''), 'UTF8')), 'hex')`;

export async function snapshot(client: Queryable): Promise<Snapshot> {
  const tables: Snapshot['tables'] = {};
  const violations: Snapshot['violations'] = {};
  for (const spec of MATRIX) {
    const cols = columnNames(spec);
    const t = `public.${ident(spec.table, [spec.table])}`;
    const timestampArray = `ARRAY[${cols.map((c) => `'${c}'`).join(', ')}]::text[]`;
    const nulls = cols.map((c) => `count(*) FILTER (WHERE t.${ident(c, cols)} IS NULL)::text AS "n_${c}"`).join(', ');
    const res = await client.query<Record<string, string>>(
      `SELECT count(*)::text AS rows, ${digest(pkSql(spec), pkSql(spec))} AS pk,
              ${digest(`(to_jsonb(t) - ${timestampArray})::text`, pkSql(spec))} AS other, ${nulls} FROM ${t} t`,
    );
    const row = res.rows[0] ?? {};
    tables[spec.table] = {
      rows: row.rows ?? '',
      pk: row.pk ?? '',
      other: row.other ?? '',
      nulls: Object.fromEntries(cols.map((c) => [c, row[`n_${c}`] ?? ''])),
    };
    for (const [a, b, strict] of spec.invariants) {
      const v = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ${t} t WHERE t.${ident(a, cols)} ${strict ? '>=' : '>'} t.${ident(b, cols)}`,
      );
      violations[`${spec.table}.${a}${strict ? '<' : '<='}${b}`] = v.rows[0]?.n ?? '';
    }
  }
  const one = async (sql: string) => (await client.query<{ v: string | null }>(sql)).rows[0]?.v ?? 'NULL';
  const domain: Snapshot['domain'] = {
    payments: await one(`SELECT count(*)::text || '/' || coalesce(sum(subtotal), 0)::text || '/' || coalesce(sum(discount_amount), 0)::text
                           || '/' || coalesce(sum(total_amount), 0)::text AS v FROM payments`),
    paymentOrderLinks: await one(`SELECT count(*)::text AS v FROM payments p JOIN orders o ON o.id = p.order_id AND o.payment_status = 'PAID'`),
    orderStatus: await one(`SELECT string_agg(s, ',' ORDER BY s) AS v FROM (SELECT status::text || '/' || payment_status::text || '=' || count(*) AS s
                              FROM orders GROUP BY status, payment_status) x`),
    // notification_outbox exists only in databases and backups from before Maintenance Phase 2.
    outboxStatus: (await hasOutbox(client))
      ? await one(`SELECT string_agg(s, ',' ORDER BY s) AS v FROM (SELECT status::text || '=' || count(*) AS s FROM notification_outbox GROUP BY status) x`)
      : 'ABSENT',
    alertState: await one(`SELECT string_agg(s, ',' ORDER BY s) AS v FROM (SELECT severity::text || '/' || coalesce(resolution::text, 'OPEN') || '=' || count(*) AS s
                             FROM stock_alerts GROUP BY severity, resolution) x`),
    movements: await one(`SELECT string_agg(s, ',' ORDER BY s) AS v FROM (SELECT type::text || '=' || count(*) || '/' || sum(quantity_delta)::text || '/' || sum(balance_after)::text AS s
                            FROM inventory_movements GROUP BY type) x`),
    stock: await one(`SELECT count(*)::text || '/' || coalesce(sum(stock_quantity), 0)::text AS v FROM ingredients`),
  };
  return { tables, domain, violations };
}

/**
 * Digest per (table, column) of every key and value; `mapping` (key -> new text) replaces values first, so the digest
 * computed BEFORE the update with the manifest mapping must equal the digest AFTER the update without one.
 */
export async function timestampDigests(client: Queryable, mapping: readonly Entry[] = []): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const spec of MATRIX) {
    for (const c of columnNames(spec)) {
      const list = mapping.filter((e) => e.table === spec.table && e.column === c);
      const col = `t.${ident(c, columnNames(spec))}`;
      const res = await client.query<{ d: string }>(
        `SELECT ${digest(`${pkSql(spec)} || '=' || coalesce(to_char(coalesce(m.v::timestamptz, ${col}) AT TIME ZONE 'UTC', ${TS_FORMAT}), 'NULL')`, pkSql(spec))} AS d
           FROM public.${ident(spec.table, [spec.table])} t
           LEFT JOIN unnest($1::text[], $2::text[]) AS m(k, v) ON m.k = ${pkSql(spec)}`,
        [list.map((e) => e.pk.join('|')), list.map((e) => e.new)],
      );
      out[`${spec.table}.${c}`] = res.rows[0]?.d ?? '';
    }
  }
  return out;
}

/** True while the historical notification_outbox table exists (databases and backups from before Maintenance Phase 2). */
export async function hasOutbox(client: Queryable): Promise<boolean> {
  const res = await client.query<{ present: boolean }>(`SELECT to_regclass('public.notification_outbox') IS NOT NULL AS present`);
  return res.rows[0]?.present === true;
}

/** PENDING events the former relay (removed in Maintenance Phase 2) could have delivered: due, younger than 24 h, not leased. */
export async function eligibleEvents(client: Queryable): Promise<string[]> {
  if (!(await hasOutbox(client))) return []; // dropped in Maintenance Phase 2: nothing can become deliverable
  const res = await client.query<{ id: string }>(
    `SELECT id::text AS id FROM notification_outbox
      WHERE status = 'PENDING' AND available_at <= now() AND now() - activated_at <= interval '24 hours'
        AND (lease_until IS NULL OR lease_until < now()) ORDER BY id`,
  );
  return res.rows.map((r) => r.id);
}

/** Largest SESSION_IDLE_TIMEOUT_MINUTES the configuration accepts (env.validation.ts: 5..1440). */
export const MAX_IDLE_MINUTES = 1_440;

/**
 * Credentials that could be usable at the transaction's now() under ANY accepted configuration, following the actual
 * rules: setup token = unused and expires_at > now (StaffService.completeSetup); session = not revoked, user active,
 * expires_at > now and idle for less than the largest accepted idle timeout (SessionService.validate). Each entry is
 * "token:<id>" or "session:<id>@<last_seen_at epoch microseconds>".
 */
export async function usableCredentials(client: Queryable): Promise<string[]> {
  const res = await client.query<{ id: string }>(
    `SELECT 'token:' || id::text AS id FROM staff_setup_tokens WHERE used_at IS NULL AND expires_at > now()
     UNION ALL
     SELECT 'session:' || s.id::text || '@' || (extract(epoch FROM s.last_seen_at) * 1000000)::bigint::text
       FROM staff_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.revoked_at IS NULL AND u.is_active AND s.expires_at > now()
        AND now() - s.last_seen_at < make_interval(mins => $1)
      ORDER BY 1`,
    [MAX_IDLE_MINUTES],
  );
  return res.rows.map((r) => r.id);
}

/**
 * Credentials a correction would make usable: any token or session usable after but not before, and any session whose
 * last_seen_at moved later (for some accepted idle timeout it would be idle before and active after). Pure.
 */
export function reactivatedCredentials(before: readonly string[], after: readonly string[]): string[] {
  const seen = new Map<string, bigint>();
  const tokens = new Set<string>();
  for (const entry of before) {
    const [id, us] = entry.split('@');
    if (us === undefined) tokens.add(entry);
    else if (id !== undefined) seen.set(id, BigInt(us));
  }
  return after.filter((entry) => {
    const [id, us] = entry.split('@');
    if (us === undefined) return !tokens.has(entry);
    const old = id === undefined ? undefined : seen.get(id);
    return old === undefined || BigInt(us) > old;
  });
}

/** Differences between two snapshots, as names only (no values). */
export function compareSnapshots(before: Snapshot, after: Snapshot): string[] {
  const problems: string[] = [];
  for (const spec of MATRIX) {
    const a = before.tables[spec.table];
    const b = after.tables[spec.table];
    if (a === undefined || b === undefined) {
      problems.push(`${spec.table}: missing`);
      continue;
    }
    for (const k of ['rows', 'pk', 'other'] as const) if (a[k] !== b[k]) problems.push(`${spec.table}.${k}`);
    for (const c of columnNames(tableSpec(spec.table))) if (a.nulls[c] !== b.nulls[c]) problems.push(`${spec.table}.${c}.nulls`);
  }
  for (const k of Object.keys(before.domain)) if (before.domain[k] !== after.domain[k]) problems.push(`domain.${k}`);
  for (const k of Object.keys(before.violations)) {
    if (BigInt(after.violations[k] ?? '0') > BigInt(before.violations[k] ?? '0')) problems.push(`ordering.${k}`);
  }
  return problems;
}
