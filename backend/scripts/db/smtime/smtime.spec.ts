/**
 * SM-TIME-01 Gate D1 offline tests: decision rules, row guard, canonical manifest, integrity verification, reverse
 * manifest, state detection, UPDATE builder, destination/role guards and fail-closed apply paths. No database.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKEND_ROOT } from '../migration-env.ts';
import { applyManifest, assertManifestBinding, updateStatement } from './apply-manifest.ts';
import { decide, decideRelated, ident, LINK_WINDOW_US, MATRIX, rowKeepsInvariants, SHIFT_US, tableSpec, TOLERANCE_US } from './matrix.ts';
import {
  canonical,
  contentOf,
  decideTable,
  deriveReverse,
  detectState,
  factsSql,
  keyOf,
  matrixSha256,
  RULES,
  RULES_V1,
  sealManifest,
  sha256,
  textToUs,
  verifyManifest,
  type Entry,
  type ManifestContent,
  type ManifestFile,
  type Queryable,
} from './manifest.ts';
import { eligibleEvents, MAX_IDLE_MINUTES, reactivatedCredentials, usableCredentials } from './integrity.ts';
import { programConnection } from './pg-tools.ts';
import {
  assertOutsideRepository,
  assertTargetName,
  checkIdentity,
  DEV_DATABASE,
  DEV_REHEARSAL_DATABASE,
  DEV_REHEARSAL_MARKER,
  REHEARSAL_MARKER,
  rehearsalOf,
  sourceOfRehearsal,
  targetUrl,
} from './target.ts';

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing test value');
  return value;
}
const H = 3_600_000_000n;
const MIN = 60_000_000n;
const A = 1_766_600_000_000_000n; // an anchor instant (µs)
const col = (name: string) => must(tableSpec('orders').columns.find((c) => c.column === name));
const U1 = '01940000-0000-7000-8000-000000000001';
const U2 = '01940000-0000-7000-8000-000000000002';

function iso(us: bigint): string {
  const ms = us / 1000n;
  const micro = (us % 1000000n).toString().padStart(6, '0');
  return `${new Date(Number(ms)).toISOString().slice(0, 19)}.${micro}Z`;
}
function fact(columns: Record<string, bigint | null>, pk = U1, anchor: bigint | null = A): Record<string, string | null> {
  const row: Record<string, string | null> = { pk, anchor_us: anchor === null ? null : anchor.toString() };
  for (const [c, v] of Object.entries(columns)) {
    row[`${c}__us`] = v === null ? null : v.toString();
    row[`${c}__old`] = v === null ? null : iso(v);
    row[`${c}__new`] = v === null ? null : iso(v + SHIFT_US);
  }
  return row;
}
function content(entries: Entry[]): ManifestContent {
  return { format: 'rmp-smtime-01-manifest/2', kind: 'forward', database: 'restaurant_test', matrixSha256: matrixSha256(), rules: RULES, counts: {}, entries, excluded: [] };
}
const entry = (pk: string, column: string, oldUs: bigint, table = 'orders'): Entry => ({
  table, pk: [pk], column, old: iso(oldUs), new: iso(oldUs + SHIFT_US), reason: 'S_SHIFTED',
});
const seal = (c: ManifestContent): ManifestFile => sealManifest(c, { generatedAt: '2026-12-25T00:00:00.000000Z', generatedBy: 'restaurant_app', databaseOid: '1' });

describe('SM-TIME-01 decision rules', () => {
  it('rule S: exactly -5 h and the tolerance edges are CORRECT; one microsecond beyond is not', () => {
    expect(decide(A - SHIFT_US, A, col('accepted_at')).decision).toBe('CORRECT');
    expect(decide(A - SHIFT_US + TOLERANCE_US, A, col('accepted_at')).decision).toBe('CORRECT');
    expect(decide(A - SHIFT_US - TOLERANCE_US, A, col('accepted_at')).decision).toBe('CORRECT');
    expect(decide(A - SHIFT_US - TOLERANCE_US - 1n, A, col('accepted_at'))).toEqual({ decision: 'EXCLUDED', reason: 'OUTSIDE_EVIDENCE_WINDOWS' });
    expect(decide(A - 3n * H, A, col('accepted_at')).decision).toBe('EXCLUDED');
  });

  it('near the anchor: ALIGNED for creation columns, AMBIGUOUS (excluded) for later-written columns', () => {
    expect(decide(A + MIN, A, col('created_at'))).toEqual({ decision: 'ALIGNED', reason: 'S_ALIGNED' });
    expect(decide(A + MIN, A, col('served_at'))).toEqual({ decision: 'EXCLUDED', reason: 'AMBIGUOUS_NEAR_CREATION' });
  });

  it('no UUIDv7 anchor: excluded', () => {
    expect(decide(A, null, col('created_at'))).toEqual({ decision: 'EXCLUDED', reason: 'NO_UUIDV7_ANCHOR' });
  });

  it('rule D: exact duration from a corrected base only (one microsecond off is excluded)', () => {
    const exp = must(tableSpec('staff_setup_tokens').columns.find((c) => c.column === 'expires_at'));
    const created = A - SHIFT_US;
    const base = { verdict: { decision: 'CORRECT' as const, reason: 'S_SHIFTED' }, valueUs: created };
    expect(decide(created + 24n * H, A, exp, base)).toEqual({ decision: 'CORRECT', reason: 'D_SHIFTED' });
    expect(decide(created + 24n * H + 1n, A, exp, base).decision).toBe('EXCLUDED');
    expect(decide(created + 24n * H, A, exp, { ...base, verdict: { decision: 'EXCLUDED', reason: 'X' } }).decision).toBe('EXCLUDED');
  });

  it('row guard: a correction that would break a held invariant excludes the whole row', () => {
    const s = tableSpec('staff_sessions');
    const created = A - SHIFT_US;
    const [c, l, e, r] = decideTable(s, [fact({ created_at: created, last_seen_at: created, expires_at: created + H - 5n, revoked_at: created + 3000n })]);
    expect([c?.decision, l?.decision, e?.decision, r?.decision]).toEqual(['EXCLUDED', 'EXCLUDED', 'EXCLUDED', 'EXCLUDED']);
    expect(c?.reason).toBe('ROW_INVARIANT_GUARD');
    expect(rowKeepsInvariants(s, { created_at: 1n, expires_at: 2n }, { created_at: 3n, expires_at: 2n })).toBe(false);
    expect(rowKeepsInvariants(s, { created_at: 3n, expires_at: 2n }, { created_at: 3n, expires_at: 2n })).toBe(true); // did not hold before
  });

  it('real-data shapes: exact 24 h setup token corrected; shifted new Date(0) outbox value excluded; NULLs untouched', () => {
    const created = A - SHIFT_US;
    const token = decideTable(tableSpec('staff_setup_tokens'), [fact({ created_at: created, expires_at: created + 24n * H, used_at: null })]);
    expect(token.map((v) => v.decision)).toEqual(['CORRECT', 'CORRECT']); // used_at NULL is not listed at all
    const outbox = decideTable(tableSpec('notification_outbox'), [
      fact({ created_at: created, activated_at: created, available_at: -SHIFT_US, lease_until: null, published_at: null }),
    ]);
    expect(outbox.find((v) => v.column === 'available_at')?.reason).toBe('OUTSIDE_EVIDENCE_WINDOWS');
    expect(outbox.find((v) => v.column === 'available_at')?.old).toBe('1969-12-31T19:00:00.000000Z');
  });

  it('a database-generated row (bootstrap owner shape) is preserved: creation ALIGNED, later equal values excluded', () => {
    const verdicts = decideTable(tableSpec('users'), [fact({ created_at: A, updated_at: A, activated_at: A, deactivated_at: null })]);
    expect(verdicts.map((v) => `${v.column}:${v.decision}`)).toEqual(['created_at:ALIGNED', 'updated_at:EXCLUDED', 'activated_at:EXCLUDED']);
    expect(verdicts.some((v) => v.decision === 'CORRECT')).toBe(false);
  });

  it('microsecond precision is kept and timestamp text converts exactly', () => {
    expect(textToUs('2026-06-15T12:34:56.789123Z')).toBe(1_781_526_896_789_123n);
    expect(textToUs('1969-12-31T19:00:00.000000Z')).toBe(-SHIFT_US);
    const [v] = decideTable(tableSpec('order_items'), [fact({ created_at: A - SHIFT_US + 123n })]);
    expect(v?.new).toBe(iso(A + 123n));
  });
});

describe('SM-TIME-01 manifest integrity', () => {
  const entries = [entry(U1, 'created_at', A - SHIFT_US), entry(U1, 'accepted_at', A - SHIFT_US + 5n), entry(U2, 'created_at', A - SHIFT_US)];

  it('canonical form is independent of key order; seal + verify round trip', () => {
    expect(canonical({ b: 1, a: [{ d: 2n, c: null }] })).toBe(canonical({ a: [{ c: null, d: 2n }], b: 1 }));
    const file = seal(content(entries));
    expect(verifyManifest(JSON.parse(JSON.stringify(file)), file.sha256, 'restaurant_test').entries).toHaveLength(3);
    expect(sha256(canonical(contentOf(file)))).toBe(file.contentSha256);
  });

  it('refuses tampering, a wrong approved hash, another database, non-5 h deltas, duplicates and bad order', () => {
    const file = seal(content(entries));
    const tampered = JSON.parse(JSON.stringify(file)) as ManifestFile;
    must(tampered.entries[0]).new = iso(A + 1n);
    expect(() => verifyManifest(tampered, file.sha256, 'restaurant_test')).toThrow(/SHA-256/);
    expect(() => verifyManifest(file, '0'.repeat(64), 'restaurant_test')).toThrow(/SHA-256/);
    expect(() => verifyManifest(file, file.sha256, 'restaurant_smtime_rehearsal')).toThrow(/another database/);
    const bad = seal(content([{ ...must(entries[0]), new: iso(A - SHIFT_US + 4n * H) }]));
    expect(() => verifyManifest(bad, bad.sha256, 'restaurant_test')).toThrow(/5-hour/);
    const dup = seal(content([must(entries[0]), must(entries[0])]));
    expect(() => verifyManifest(dup, dup.sha256, 'restaurant_test')).toThrow(/Duplicate|order/);
    const unordered = seal(content([must(entries[2]), must(entries[0])]));
    expect(() => verifyManifest(unordered, unordered.sha256, 'restaurant_test')).toThrow(/order/);
    const other = seal({ ...content(entries), matrixSha256: '1'.repeat(64) });
    expect(() => verifyManifest(other, other.sha256, 'restaurant_test')).toThrow(/matrix/);
  });

  it('reverse manifest is the exact inverse, verifies, and cannot be reversed again', () => {
    const fwd = seal(content(entries));
    const rev = seal(deriveReverse(fwd));
    expect(rev.entries.map((e) => [e.old, e.new])).toEqual(fwd.entries.map((e) => [e.new, e.old]));
    expect(rev.forwardContentSha256).toBe(fwd.contentSha256);
    expect(verifyManifest(rev, rev.sha256, 'restaurant_test').kind).toBe('reverse');
    expect(() => deriveReverse(rev)).toThrow();
  });

  it('state detection: entirely unapplied, entirely applied, mixed/conflicting/missing', () => {
    const map = (pick: (e: Entry, i: number) => string | null | undefined) => new Map(entries.map((e, i) => [keyOf(e), pick(e, i)]));
    expect(detectState(entries, map((e) => e.old)).state).toBe('UNAPPLIED');
    expect(detectState(entries, map((e) => e.new)).state).toBe('APPLIED');
    expect(detectState(entries, map((e, i) => (i === 0 ? e.new : e.old))).state).toBe('MIXED');
    expect(detectState(entries, map((e, i) => (i === 1 ? iso(A) : e.old))).tally.other).toBe(1);
    expect(detectState(entries, map((e, i) => (i === 2 ? undefined : e.old))).state).toBe('MIXED');
    expect(detectState(entries, map((e, i) => (i === 2 ? null : e.old))).state).toBe('MIXED');
  });
});

describe('SM-TIME-01 SQL builders (allowlist only, parameterized values)', () => {
  it('one UPDATE per table: all columns of a row together, matched by key and exact old values', () => {
    const list = [entry(U2, 'created_at', A - SHIFT_US), entry(U1, 'accepted_at', A - SHIFT_US), entry(U1, 'created_at', A - SHIFT_US)];
    const s = updateStatement('orders', list);
    expect(s.rows).toBe(2);
    expect(s.values[0]).toEqual([U1, U2]);
    expect(s.values).toHaveLength(5); // keys + (old,new) x 2 columns
    expect(s.values[3]).toEqual([iso(A - SHIFT_US), null]); // accepted_at old: only U1
    expect(s.text).toContain('t."accepted_at" = m."accepted_at__old"::timestamptz');
    expect(s.text).not.toContain(U1);
    const composite = updateStatement('order_ingredient_requirements', [{ ...entry(U1, 'created_at', A - SHIFT_US), table: 'order_ingredient_requirements', pk: [U1, U2] }]);
    expect(composite.text).toContain(`split_part(m.k, '|', 2)::uuid`);
    expect(() => updateStatement('users; DROP TABLE x', [])).toThrow(/allowlist/);
  });

  it('identifiers outside the allowlist are refused; facts SQL is built from the matrix only', () => {
    expect(() => ident('created_at"; --', ['created_at'])).toThrow();
    expect(() => ident('password_hash', ['created_at'])).toThrow();
    for (const spec of MATRIX) expect(factsSql(spec)).not.toMatch(/password|token_hash|email|full_name/);
  });

  it('scripts never disable constraints or triggers, change permissions or run as restaurant_app for corrections', () => {
    for (const name of ['apply-manifest.ts', 'manifest.ts', 'integrity.ts', 'pg-tools.ts', 'restore-compare.ts']) {
      const text = readFileSync(join(BACKEND_ROOT, 'scripts', 'db', 'smtime', name), 'utf8');
      expect(text).not.toMatch(/DISABLE TRIGGER|session_replication_role|\bGRANT\s|\bREVOKE\s|ALTER TABLE|DROP |TRUNCATE|DEFERRED/i);
    }
    const apply = readFileSync(join(BACKEND_ROOT, 'scripts', 'db', 'smtime', 'apply-manifest.ts'), 'utf8');
    expect(apply).toContain(`connectTarget('migrator', database, 'smtime-apply', options)`);
    expect(apply).not.toContain(`connectTarget('app'`);
  });
});

describe('SM-TIME-01 destination and role guards', () => {
  const sources = {
    runtime: 'postgresql://restaurant_app:pw@localhost:5432/restaurant_dev',
    migration: 'postgresql://restaurant_migrator:pw@localhost:5432/restaurant_dev',
    shadow: 'postgresql://restaurant_migrator:pw@localhost:5432/restaurant-dev-shadow',
  };

  it('only restaurant_test and the rehearsal database are accepted', () => {
    for (const name of ['restaurant-dev-shadow', 'restaurant_schema_check', 'postgres', '']) {
      expect(() => assertTargetName(name)).toThrow(/allows only/);
    }
    expect(() => assertTargetName('restaurant_dev')).toThrow(/opt-in/); // only through the Gate F path
    expect(new URL(targetUrl('migrator', 'restaurant_test', sources)).pathname).toBe('/restaurant_test');
    expect(new URL(targetUrl('app', 'restaurant_smtime_rehearsal', sources)).username).toBe('restaurant_app');
  });

  it('refuses destination/options parameters, the wrong user and a target equal to a configured database', () => {
    expect(() => targetUrl('migrator', 'restaurant_test', { ...sources, migration: `${sources.migration}?options=-c%20x` })).toThrow(/parameter/);
    expect(() => targetUrl('migrator', 'restaurant_test', { ...sources, migration: `${sources.migration}?host=other` })).toThrow(/parameter/);
    expect(() => targetUrl('migrator', 'restaurant_test', { ...sources, migration: sources.runtime })).toThrow(/not for restaurant_migrator/);
    expect(() => targetUrl('migrator', 'restaurant_test', { ...sources, shadow: 'postgresql://x@127.0.0.1:5432/restaurant_test' })).toThrow(/shadow/);
    expect(() => targetUrl('app', 'restaurant_test', { migration: sources.migration })).toThrow(/not configured/);
  });

  it('live identity: database, current_user = session_user, owner, marker, PostgreSQL 17 and UTC', () => {
    const ok = { database: 'restaurant_test', database_oid: '1', owner: 'restaurant_migrator', role: 'restaurant_migrator', session_role: 'restaurant_migrator', marker: null, server_version: '170010', time_zone: 'UTC' };
    expect(checkIdentity(ok, 'restaurant_test', 'migrator').role).toBe('restaurant_migrator');
    expect(() => checkIdentity({ ...ok, role: 'restaurant_app', session_role: 'restaurant_app' }, 'restaurant_test', 'migrator')).toThrow(/not restaurant_migrator/);
    expect(() => checkIdentity({ ...ok, session_role: 'postgres' }, 'restaurant_test', 'migrator')).toThrow(/session/);
    expect(() => checkIdentity({ ...ok, database: 'restaurant_dev' }, 'restaurant_test', 'migrator')).toThrow(/unexpected database/);
    expect(() => checkIdentity({ ...ok, marker: REHEARSAL_MARKER }, 'restaurant_test', 'migrator')).toThrow(/marker/);
    expect(() => checkIdentity({ ...ok, database: 'restaurant_smtime_rehearsal' }, 'restaurant_smtime_rehearsal', 'migrator')).toThrow(/marker/);
    expect(checkIdentity({ ...ok, database: 'restaurant_smtime_rehearsal', marker: REHEARSAL_MARKER }, 'restaurant_smtime_rehearsal', 'migrator').marker).toBe(REHEARSAL_MARKER);
    expect(() => checkIdentity({ ...ok, owner: 'postgres' }, 'restaurant_test', 'migrator')).toThrow(/owned/);
    expect(() => checkIdentity({ ...ok, server_version: '180001' }, 'restaurant_test', 'migrator')).toThrow(/17/);
    expect(() => checkIdentity({ ...ok, time_zone: 'Asia/Karachi' }, 'restaurant_test', 'migrator')).toThrow(/UTC/);
    expect(() => checkIdentity(undefined, 'restaurant_test', 'migrator')).toThrow();
  });

  it('artifacts outside the repository only; the password reaches only the child environment', () => {
    expect(() => assertOutsideRepository(join(BACKEND_ROOT, 'tmp'))).toThrow(/outside/);
    expect(() => assertOutsideRepository(join(BACKEND_ROOT, '..'))).toThrow(/outside/);
    expect(assertOutsideRepository(join(BACKEND_ROOT, '..', '..', 'rms-maintenance'))).toContain('rms-maintenance');
    const conn = programConnection('postgresql://restaurant_migrator:s%40cret@localhost:5433/restaurant_test?sslmode=require', 'restaurant_test');
    expect(conn.env.PGPASSWORD).toBe('s@cret');
    expect(conn.env.PGSSLMODE).toBe('require');
    expect(conn.args.join(' ')).not.toContain('cret');
    expect(conn.args).toContain('--no-password');
  });
});

describe('SM-TIME-01 format 2 rules L and B (Gate F2)', () => {
  const S = SHIFT_US;
  const MS = 1000n;
  const link = { column: 'accepted_at', source: 'x', link: { refs: 'SELECT 1', label: 'x' } };
  const bracket = { column: 'ready_at', source: 'x', bracket: { lower: 'SELECT 1', upper: 'SELECT 2', label: 'x' } };
  const ev = (refs: bigint[], lower: bigint | null = null, upper: bigint | null = null) => ({ refs, lower, upper });
  const REF = A + 9n * MIN; // a related row created 9 minutes after this row

  it('rule L: shifted value linked to a same-transaction UUIDv7 -> CORRECT; already correct -> ALIGNED; ambiguous or unlinked -> EXCLUDED', () => {
    expect(decideRelated(REF + 3n * MS - S, link, ev([REF]))).toEqual({ decision: 'CORRECT', reason: 'L_SHIFTED' });
    expect(decideRelated(REF - 9n * MS - S, link, ev([REF]))).toEqual({ decision: 'CORRECT', reason: 'L_SHIFTED' });
    expect(decideRelated(REF + 3n * MS, link, ev([REF]))).toEqual({ decision: 'ALIGNED', reason: 'L_ALIGNED' }); // post-Gate-B write
    expect(decideRelated(REF - S, link, ev([REF, REF - S]))).toEqual({ decision: 'EXCLUDED', reason: 'L_NOT_LINKED' }); // both explanations
    expect(decideRelated(REF + LINK_WINDOW_US + 1n - S, link, ev([REF]))).toEqual({ decision: 'EXCLUDED', reason: 'L_NOT_LINKED' });
    expect(decideRelated(REF - S, link, ev([]))).toEqual({ decision: 'EXCLUDED', reason: 'L_NO_RELATED_EVENT' });
    // A value merely before creation with +5 h plausible is NOT enough without a linked event.
    expect(decide(A - 4n * H, A, link, undefined, ev([]))).toEqual({ decision: 'EXCLUDED', reason: 'L_NO_RELATED_EVENT' });
  });

  it('rule B: inside the enforced lifecycle bracket only after the shift; already correct, outside or ambiguous excluded', () => {
    const lo = A + 9n * MIN;
    const hi = A + 25n * MIN;
    expect(decideRelated(A + 12n * MIN - S, bracket, ev([], lo, hi))).toEqual({ decision: 'CORRECT', reason: 'B_SHIFTED' });
    expect(decideRelated(A + 12n * MIN, bracket, ev([], lo, hi))).toEqual({ decision: 'ALIGNED', reason: 'B_ALIGNED' });
    expect(decideRelated(A + 30n * MIN - S, bracket, ev([], lo, hi))).toEqual({ decision: 'EXCLUDED', reason: 'B_OUTSIDE_BRACKET' });
    expect(decideRelated(lo - S, bracket, ev([], lo, hi))?.decision).toBe('EXCLUDED'); // the bounds are strict
    expect(decideRelated(A - S, bracket, ev([], lo, null))).toEqual({ decision: 'EXCLUDED', reason: 'B_NO_BRACKET' });
    expect(decideRelated(A - S, bracket, ev([], hi, lo))).toEqual({ decision: 'EXCLUDED', reason: 'B_NO_BRACKET' });
    // a bracket wider than 5 h cannot tell a correct value from a shifted one
    expect(decideRelated(A + 7n * H, bracket, ev([], A, A + 10n * H))).toEqual({ decision: 'EXCLUDED', reason: 'B_AMBIGUOUS' });
  });

  it('mixed origins in one order row: rule S creation, L and B later columns, a database-generated value aligned', () => {
    const stockOut = A + 8n * MIN + 54n * 1000n * MS; // the acceptance STOCK_OUT movement (UUIDv7)
    const payment = A + 25n * MIN; // the payment (UUIDv7)
    const row = {
      ...fact({
        created_at: A - S,
        updated_at: payment - 10n * MS, // already correct (post-Gate-B write): aligned with the payment
        accepted_at: stockOut + 3n * MS - S,
        ready_at: A + 11n * MIN - S,
        served_at: A + 20n * MIN - S,
        cancelled_at: null,
        inventory_deducted_at: stockOut + 3n * MS - S,
      }),
      updated_at__refs: String(payment),
      accepted_at__refs: String(stockOut),
      inventory_deducted_at__refs: String(stockOut),
      ready_at__lo: String(stockOut),
      ready_at__hi: String(payment),
      served_at__lo: String(stockOut),
      served_at__hi: String(payment),
    };
    const v2 = Object.fromEntries(decideTable(tableSpec('orders'), [row], 2).map((v) => [v.column, v.reason]));
    expect(v2).toEqual({
      created_at: 'S_SHIFTED', updated_at: 'L_ALIGNED', accepted_at: 'L_SHIFTED', ready_at: 'B_SHIFTED',
      served_at: 'B_SHIFTED', inventory_deducted_at: 'L_SHIFTED',
    });
    // Format 1 (the approved D1 rules) ignores the related evidence: later columns excluded, creation held by the row guard.
    const v1 = Object.fromEntries(decideTable(tableSpec('orders'), [row], 1).map((v) => [v.column, v.reason]));
    expect(v1.created_at).toBe('ROW_INVARIANT_GUARD');
    expect(v1.accepted_at).toBe('OUTSIDE_EVIDENCE_WINDOWS');
    expect(v1.ready_at).toBe('OUTSIDE_EVIDENCE_WINDOWS');
  });

  it('format 1 stays exactly the approved D1 matrix and rules; format 2 queries related evidence only from the allowlist', () => {
    expect(matrixSha256(1)).toBe('f443eba1352a4c412db941beae974b4cc864c2669d3f4c8cd1066f8282f8185b'); // restaurant_test D1/D3 manifests
    expect(matrixSha256(2)).not.toBe(matrixSha256(1));
    expect(factsSql(tableSpec('orders'), 1)).not.toContain('__refs');
    expect(factsSql(tableSpec('orders'), 2)).toContain('"accepted_at__refs"');
    expect(factsSql(tableSpec('menu_items'), 2)).not.toMatch(/__refs|__lo/); // no rule for menu items (no independent evidence)
    expect(factsSql(tableSpec('staff_sessions'), 2)).not.toMatch(/__refs|__lo/); // sessions stay excluded
    const v1 = seal({ ...content([]), format: 'rmp-smtime-01-manifest/1', matrixSha256: matrixSha256(1), rules: RULES_V1 });
    expect(verifyManifest(v1, v1.sha256, 'restaurant_test').format).toBe('rmp-smtime-01-manifest/1');
    const mixed = seal({ ...content([]), format: 'rmp-smtime-01-manifest/1' }); // format 1 with the format 2 matrix
    expect(() => verifyManifest(mixed, mixed.sha256, 'restaurant_test')).toThrow(/matrix or rule set/);
  });
});

describe('SM-TIME-01 Gate F development remediation path', () => {
  const sources = {
    runtime: 'postgresql://restaurant_app:pw@localhost:5432/restaurant_dev',
    migration: 'postgresql://restaurant_migrator:pw@localhost:5432/restaurant_dev',
    shadow: 'postgresql://restaurant_migrator:pw@localhost:5432/restaurant-dev-shadow',
  };
  const dev = { devRemediation: true };
  const row = { database: 'restaurant_dev', database_oid: '42', owner: 'restaurant_migrator', role: 'restaurant_migrator', session_role: 'restaurant_migrator', marker: null, server_version: '170010', time_zone: 'UTC' };

  it('dev targets need the explicit opt-in; shadow, schema-check, production and other names stay refused', () => {
    for (const name of [DEV_DATABASE, DEV_REHEARSAL_DATABASE]) {
      expect(() => assertTargetName(name)).toThrow(/opt-in/);
      expect(() => assertTargetName(name, { devRemediation: false })).toThrow(/opt-in/);
      expect(assertTargetName(name, dev)).toBe(name);
      expect(() => targetUrl('migrator', name as never, sources)).toThrow(/opt-in/);
    }
    for (const name of ['restaurant-dev-shadow', 'restaurant_schema_check', 'restaurant_prod', 'restaurant', 'postgres']) {
      expect(() => assertTargetName(name, dev)).toThrow(/allows only/);
    }
    expect(assertTargetName('restaurant_test', dev)).toBe('restaurant_test'); // the opt-in does not change test targets
  });

  it('restaurant_dev only when the configured URL names it; never the shadow; the rehearsal never a configured database', () => {
    expect(new URL(targetUrl('migrator', DEV_DATABASE, sources, dev)).pathname).toBe('/restaurant_dev');
    expect(new URL(targetUrl('app', DEV_DATABASE, sources, dev)).username).toBe('restaurant_app');
    expect(new URL(targetUrl('migrator', DEV_REHEARSAL_DATABASE, sources, dev)).pathname).toBe('/restaurant_smtime_dev_rehearsal');
    const elsewhere = { ...sources, migration: 'postgresql://restaurant_migrator:pw@db.example:5432/restaurant_prod' };
    expect(() => targetUrl('migrator', DEV_DATABASE, elsewhere, dev)).toThrow(/names restaurant_dev/);
    expect(() => targetUrl('migrator', DEV_REHEARSAL_DATABASE, elsewhere, dev)).toThrow(/names restaurant_dev/);
    expect(() => targetUrl('migrator', DEV_DATABASE, { ...sources, shadow: sources.migration }, dev)).toThrow(/shadow/);
    expect(() =>
      targetUrl('migrator', DEV_REHEARSAL_DATABASE, { ...sources, shadow: 'postgresql://x@localhost:5432/restaurant_smtime_dev_rehearsal' }, dev),
    ).toThrow(/shadow/);
    expect(() => targetUrl('migrator', DEV_DATABASE, { ...sources, migration: `${sources.migration}?options=-c%20x` }, dev)).toThrow(/parameter/);
    expect(() => targetUrl('migrator', DEV_DATABASE, { ...sources, migration: sources.runtime }, dev)).toThrow(/not for restaurant_migrator/);
    // restaurant_test keeps its original rule: a target equal to a configured database is refused.
    expect(() => targetUrl('migrator', 'restaurant_test', { ...sources, migration: 'postgresql://restaurant_migrator:pw@localhost:5432/restaurant_test' })).toThrow(/migration/);
  });

  it('each marker is valid only for its own rehearsal database; restaurant_dev must carry none', () => {
    expect(checkIdentity(row, DEV_DATABASE, 'migrator').database).toBe('restaurant_dev');
    expect(() => checkIdentity({ ...row, marker: DEV_REHEARSAL_MARKER }, DEV_DATABASE, 'migrator')).toThrow(/marker/);
    expect(() => checkIdentity({ ...row, marker: REHEARSAL_MARKER }, DEV_DATABASE, 'migrator')).toThrow(/marker/);
    const reh = { ...row, database: DEV_REHEARSAL_DATABASE };
    expect(checkIdentity({ ...reh, marker: DEV_REHEARSAL_MARKER }, DEV_REHEARSAL_DATABASE, 'migrator').marker).toBe(DEV_REHEARSAL_MARKER);
    expect(() => checkIdentity({ ...reh, marker: REHEARSAL_MARKER }, DEV_REHEARSAL_DATABASE, 'migrator')).toThrow(/marker/);
    expect(() => checkIdentity(reh, DEV_REHEARSAL_DATABASE, 'migrator')).toThrow(/marker/);
    const testReh = { ...row, database: 'restaurant_smtime_rehearsal', marker: DEV_REHEARSAL_MARKER };
    expect(() => checkIdentity(testReh, 'restaurant_smtime_rehearsal', 'migrator')).toThrow(/marker/);
    expect(() => checkIdentity({ ...row, database: 'restaurant_test', marker: DEV_REHEARSAL_MARKER }, 'restaurant_test', 'migrator')).toThrow(/marker/);
    expect(() => checkIdentity({ ...row, owner: 'postgres' }, DEV_DATABASE, 'migrator')).toThrow(/owned/);
    expect(() => checkIdentity({ ...row, role: 'restaurant_app', session_role: 'restaurant_app' }, DEV_DATABASE, 'migrator')).toThrow(/not restaurant_migrator/);
    expect(() => checkIdentity({ ...row, database: 'restaurant-dev-shadow' }, DEV_DATABASE, 'migrator')).toThrow(/unexpected database/);
  });

  it('backups restore only into the rehearsal database of their own source', () => {
    expect(rehearsalOf('restaurant_test')).toBe('restaurant_smtime_rehearsal');
    expect(rehearsalOf(DEV_DATABASE)).toBe(DEV_REHEARSAL_DATABASE);
    expect(() => rehearsalOf(DEV_REHEARSAL_DATABASE)).toThrow(/source/);
    expect(sourceOfRehearsal(DEV_REHEARSAL_DATABASE)).toBe(DEV_DATABASE);
    expect(() => sourceOfRehearsal(DEV_DATABASE)).toThrow(/rehearsal/);
    expect(() => sourceOfRehearsal('restaurant_test')).toThrow(/rehearsal/);
    const tools = readFileSync(join(BACKEND_ROOT, 'scripts/db/smtime/pg-tools.ts'), 'utf8');
    expect(tools).toContain("startsWith(`${sourceOfRehearsal(target)}-smtime-`)");
    expect(tools).toContain('rehearsalOf(source); // only a real source database');
  });

  it('a manifest is bound to its database name and OID: restaurant_test manifests never apply to restaurant_dev', () => {
    const manifest = { database: DEV_DATABASE, meta: { generatedAt: '', generatedBy: 'restaurant_migrator', databaseOid: '42' } } as never;
    expect(() => { assertManifestBinding(manifest, { database: DEV_DATABASE, databaseOid: '42' }); }).not.toThrow();
    expect(() => { assertManifestBinding(manifest, { database: DEV_DATABASE, databaseOid: '43' }); }).toThrow(/OID/);
    const testManifest = { database: 'restaurant_test', meta: { generatedAt: '', generatedBy: 'x', databaseOid: '42' } } as never;
    expect(() => { assertManifestBinding(testManifest, { database: DEV_DATABASE, databaseOid: '42' }); }).toThrow(/not generated/);
    const noOid = { database: DEV_DATABASE, meta: { generatedAt: '', generatedBy: 'x', databaseOid: '' } } as never;
    expect(() => { assertManifestBinding(noOid, { database: DEV_DATABASE, databaseOid: '' }); }).toThrow();
    const apply = readFileSync(join(BACKEND_ROOT, 'scripts/db/smtime/apply-manifest.ts'), 'utf8');
    expect(apply).toContain("connectTarget('migrator', database, 'smtime-apply', options)"); // restaurant_app never applies
    expect(apply).toContain('assertManifestBinding(manifest, identity)');
  });
});

describe('SM-TIME-01 apply fails closed without writing', () => {
  function fakeClient(current: (e: Entry) => string | null) {
    const statements: string[] = [];
    const client = {
      query: (text: string, values?: unknown[]) => {
        statements.push(text.trim().split(/\s+/).slice(0, 2).join(' '));
        if (text.includes('= ANY($1::text[])')) {
          const keys = (values?.[0] as string[] | undefined) ?? [];
          const col = /t\."([a-z_]+)" AT TIME ZONE/.exec(text)?.[1] ?? '';
          const rows = keys.map((k) => ({ k, v: current({ table: 'orders', pk: [k], column: col, old: '', new: '', reason: '' }) }));
          return Promise.resolve({ rows, rowCount: rows.length });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      },
    };
    return { client: client as unknown as Queryable, statements };
  }
  const entries = [entry(U1, 'created_at', A - SHIFT_US), entry(U1, 'accepted_at', A - SHIFT_US)];
  const file = seal(content(entries));
  const byKey = new Map(entries.map((e) => [`${e.pk[0] ?? ''}|${e.column}`, e]));

  it('mixed state: throws, rolls back, never updates', async () => {
    const { client, statements } = fakeClient((e) => (e.column === 'created_at' ? (byKey.get(`${e.pk[0] ?? ''}|created_at`)?.new ?? null) : (byKey.get(`${e.pk[0] ?? ''}|accepted_at`)?.old ?? null)));
    await expect(applyManifest(client, 'restaurant_test', file, undefined, true)).rejects.toThrow(/Mixed/);
    expect(statements).toContain('ROLLBACK');
    expect(statements.some((s) => s.startsWith('UPDATE'))).toBe(false);
    expect(statements.some((s) => s.startsWith('LOCK TABLE'))).toBe(true);
  });

  it('already applied: verified no-op, nothing written, not committed', async () => {
    const { client, statements } = fakeClient((e) => byKey.get(`${e.pk[0] ?? ''}|${e.column}`)?.new ?? null);
    const report = await applyManifest(client, 'restaurant_test', file, undefined, true);
    expect(report).toMatchObject({ state: 'APPLIED', committed: false });
    expect(statements.some((s) => s.startsWith('UPDATE') || s === 'COMMIT')).toBe(false);
  });

  it('a reverse manifest without its forward manifest, or not its exact inverse, is refused before any statement', async () => {
    const rev = seal(deriveReverse(file));
    const { client, statements } = fakeClient(() => null);
    await expect(applyManifest(client, 'restaurant_test', rev, undefined, false)).rejects.toThrow(/forward/);
    const other = seal(content([entry(U2, 'created_at', A - SHIFT_US)]));
    await expect(applyManifest(client, 'restaurant_test', rev, other, false)).rejects.toThrow(/inverse/);
    expect(statements).toEqual([]);
  });
});

describe('SM-TIME-01 reactivation safeguards (Gate E)', () => {
  const S = '0190a000-0000-7000-8000-00000000000';
  it('refuses any expired setup token or session that a correction would make usable', () => {
    const before = [`token:${S}1`, `session:${S}2@1000`, `session:${S}3@5000`];
    // unchanged sets: nothing reactivated
    expect(reactivatedCredentials(before, before)).toEqual([]);
    // a token whose expiry moved past now, a session whose expires_at moved past now
    expect(reactivatedCredentials(before, [...before, `token:${S}4`, `session:${S}5@9000`])).toEqual([`token:${S}4`, `session:${S}5@9000`]);
    // a still-usable session whose last_seen_at moved later: idle under some accepted timeout before, active after
    expect(reactivatedCredentials(before, [`token:${S}1`, `session:${S}2@1001`, `session:${S}3@5000`])).toEqual([`session:${S}2@1001`]);
    // credentials disappearing or last_seen_at moving earlier never reactivate anything
    expect(reactivatedCredentials(before, [`session:${S}2@999`])).toEqual([]);
  });

  it('Maintenance Phase 2: without notification_outbox no event can become deliverable and the table is not queried', async () => {
    const seen: string[] = [];
    const client = { query: (sql: string) => { seen.push(sql); return Promise.resolve({ rows: [{ present: false }] }); } };
    await expect(eligibleEvents(client as never)).resolves.toEqual([]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('to_regclass');
  });

  it('credential and notification rules follow the application (idle, active user, revocation, 24 h, lease)', async () => {
    const seen: { sql: string; values: unknown[] | undefined }[] = [];
    const client = {
      query: (sql: string, values?: unknown[]) => {
        seen.push({ sql, values });
        // A historical database (backup from before Maintenance Phase 2) still has notification_outbox.
        return Promise.resolve({ rows: sql.includes('to_regclass') ? [{ present: true }] : [] });
      },
    };
    await usableCredentials(client as never);
    await eligibleEvents(client as never);
    const [cred, presence, events] = seen;
    expect(presence?.sql).toContain("to_regclass('public.notification_outbox')");
    expect(cred?.sql).toContain('used_at IS NULL AND expires_at > now()');
    expect(cred?.sql).toContain('s.revoked_at IS NULL AND u.is_active AND s.expires_at > now()');
    expect(cred?.sql).toContain('now() - s.last_seen_at < make_interval(mins => $1)');
    expect(cred?.values).toEqual([MAX_IDLE_MINUTES]);
    expect(MAX_IDLE_MINUTES).toBe(1_440); // env.validation.ts upper bound for SESSION_IDLE_TIMEOUT_MINUTES
    // Historical outbox rows: the former relay (removed in Maintenance Phase 2) could claim PENDING, due, unleased events
    // younger than 24 h; the correction must never make such a row eligible again.
    expect(events?.sql).toContain("status = 'PENDING' AND available_at <= now() AND now() - activated_at <= interval '24 hours'");
    expect(events?.sql).toContain('(lease_until IS NULL OR lease_until < now())');
    const apply = readFileSync(join(BACKEND_ROOT, 'scripts/db/smtime/apply-manifest.ts'), 'utf8');
    expect(apply).toContain('reactivatedCredentials(usableBefore, await usableCredentials(client))');
    expect(apply).toContain('newlyEligible.length > 0');
  });
});
