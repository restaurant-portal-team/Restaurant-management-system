/**
 * SM-TIME-01 Gate D correction / rollback. PREPARED IN D1; EXECUTION REQUIRES SEPARATE HUMAN APPROVAL (D2 rehearsal
 * database, D3 restaurant_test).
 *
 *   node scripts/db/smtime/apply-manifest.ts --database <db> --confirm-database <db> --manifest <file> --sha256 <hex>
 *        [--forward-manifest <file> --forward-sha256 <hex>]   (required for a reverse manifest = rollback)
 *        [--execute]                                          (without it: full run, then ROLLBACK = dry run)
 *
 * Safeguards (any failure -> ROLLBACK, exit code 1, no partial change):
 *  - destination guard (restaurant_test or the marked rehearsal database only) and role guard (restaurant_migrator only;
 *    restaurant_app is refused); UTC session; typed --confirm-database must equal --database;
 *  - manifest SHA-256 equals the approved value, structure/order/5-hour deltas verified, matrix and rules unchanged;
 *  - one transaction: REPEATABLE READ, lock_timeout 5 s, statement_timeout 120 s, idle-in-transaction 300 s, all 15 tables
 *    locked IN SHARE ROW EXCLUSIVE MODE before the first read (no concurrent writer);
 *  - state: UNAPPLIED -> apply; APPLIED -> verified no-op (nothing written); MIXED/conflict/missing rows -> fail;
 *  - forward: the manifest regenerated from live data in the same transaction must have the same content SHA-256;
 *    reverse: must be the exact inverse of the verified forward manifest;
 *  - one UPDATE per table (all columns of a row together, so CHECK constraints see the final row), each row matched by
 *    primary key AND the exact old value of every changed column; affected rows must equal the manifest;
 *  - after: row counts, key sets, non-timestamp digests, NULL counts, domain figures unchanged; timestamp digests equal
 *    the expected mapping exactly (excluded and other values unchanged); no new ordering violation; no PENDING event
 *    newly deliverable; forward: nothing left to correct and every corrected creation value aligned with its UUIDv7;
 *    reverse: the regenerated forward content equals the original forward manifest (full restoration).
 *  - constraints and triggers are never disabled; no permission is changed.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { columnNames, ident, MATRIX, tableSpec, versionOf } from './matrix.ts';
import {
  canonical,
  collect,
  contentOf,
  currentValues,
  deriveReverse,
  detectState,
  keyOf,
  sha256,
  verifyManifest,
  type Entry,
  type ManifestFile,
  type Queryable,
} from './manifest.ts';
import {
  compareSnapshots,
  eligibleEvents,
  reactivatedCredentials,
  snapshot,
  timestampDigests,
  usableCredentials,
} from './integrity.ts';
import { assertTargetName, connectTarget, GuardError, type LiveIdentity } from './target.ts';

/** One UPDATE statement for one table (pure; parameter arrays + identifiers from the allowlist only). */
export function updateStatement(table: string, entries: readonly Entry[]): { text: string; values: (string | null)[][]; rows: number } {
  const spec = tableSpec(table);
  const cols = columnNames(spec).filter((c) => entries.some((e) => e.column === c));
  const keys = [...new Set(entries.map((e) => e.pk.join('|')))].sort();
  const values: (string | null)[][] = [keys];
  for (const c of cols) {
    const byKey = new Map(entries.filter((e) => e.column === c).map((e) => [e.pk.join('|'), e]));
    values.push(keys.map((k) => byKey.get(k)?.old ?? null), keys.map((k) => byKey.get(k)?.new ?? null));
  }
  const names = cols.flatMap((c) => [`${c}__old`, `${c}__new`]);
  const params = values.map((_, i) => `$${String(i + 1)}::text[]`).join(', ');
  const keyMatch =
    spec.pk.length === 1
      ? `t.${ident(spec.pk[0] ?? '', spec.pk)} = m.k::uuid`
      : spec.pk.map((c, i) => `t.${ident(c, spec.pk)} = split_part(m.k, '|', ${String(i + 1)})::uuid`).join(' AND ');
  const sets = cols.map((c) => `${ident(c, cols)} = CASE WHEN m."${c}__new" IS NULL THEN t.${ident(c, cols)} ELSE m."${c}__new"::timestamptz END`);
  const guards = cols.map((c) => `(m."${c}__old" IS NULL OR t.${ident(c, cols)} = m."${c}__old"::timestamptz)`);
  const text =
    `UPDATE public.${ident(table, [table])} AS t SET ${sets.join(', ')} ` +
    `FROM unnest(${params}) AS m(k, ${names.map((n) => `"${n}"`).join(', ')}) WHERE ${keyMatch} AND ${guards.join(' AND ')}`;
  return { text, values, rows: keys.length };
}

const LOCK_SQL = `LOCK TABLE ${MATRIX.map((s) => `public.${ident(s.table, [s.table])}`).join(', ')} IN SHARE ROW EXCLUSIVE MODE`;

export interface ApplyReport {
  mode: 'forward' | 'reverse';
  state: string;
  tally: Record<string, number>;
  updatedRows: Record<string, number>;
  checks: string[];
  committed: boolean;
}

/** Runs the whole procedure on an open, verified migrator connection. */
export async function applyManifest(
  client: Queryable,
  database: string,
  manifest: ManifestFile,
  forward: ManifestFile | undefined,
  execute: boolean,
): Promise<ApplyReport> {
  const mode = manifest.kind;
  if (mode === 'reverse') {
    if (forward === undefined) throw new Error('A reverse manifest needs the verified forward manifest.');
    if (canonical(deriveReverse(forward)) !== canonical(contentOf(manifest))) throw new Error('The reverse manifest is not the exact inverse.');
  }
  const report: ApplyReport = { mode, state: '', tally: {}, updatedRows: {}, checks: [], committed: false };
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '120s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '300s'");
    await client.query(LOCK_SQL);
    const { state, tally } = detectState(manifest.entries, await currentValues(client, manifest.entries));
    report.state = state;
    report.tally = tally;
    if (state === 'MIXED') throw new Error('Mixed, conflicting or missing values: nothing was changed.');
    if (state === 'APPLIED') {
      report.checks.push('already applied: verified no-op, nothing written');
      await client.query('ROLLBACK');
      return report;
    }
    if (mode === 'forward') {
      const live = await collect(client, database, versionOf(manifest.format));
      if (sha256(canonical(live.content)) !== manifest.contentSha256) throw new Error('The live data no longer matches the manifest.');
      report.checks.push('manifest revalidated against live data (same content SHA-256)');
    }
    const before = await snapshot(client);
    const expected = await timestampDigests(client, manifest.entries);
    const eligibleBefore = new Set(await eligibleEvents(client));
    const usableBefore = await usableCredentials(client);

    for (const spec of MATRIX) {
      const list = manifest.entries.filter((e) => e.table === spec.table);
      if (list.length === 0) continue;
      const stmt = updateStatement(spec.table, list);
      const res = await client.query(stmt.text, stmt.values);
      if (res.rowCount !== stmt.rows) throw new Error(`Unexpected affected-row count in ${spec.table}.`);
      report.updatedRows[spec.table] = stmt.rows;
    }

    const problems = compareSnapshots(before, await snapshot(client));
    const actual = await timestampDigests(client);
    for (const k of Object.keys(expected)) if (expected[k] !== actual[k]) problems.push(`timestamps.${k}`);
    const newlyEligible = (await eligibleEvents(client)).filter((id) => !eligibleBefore.has(id));
    if (newlyEligible.length > 0) problems.push(`notifications: ${String(newlyEligible.length)} PENDING event(s) newly deliverable`);
    const reactivated = reactivatedCredentials(usableBefore, await usableCredentials(client));
    if (reactivated.length > 0) problems.push(`credentials: ${String(reactivated.length)} expired token(s)/session(s) would become usable`);
    const after = await collect(client, database, versionOf(manifest.format));
    if (mode === 'forward') {
      if (after.content.entries.length !== 0) problems.push('values still eligible for correction after the update');
      for (const e of manifest.entries) {
        const v = after.verdicts.get(keyOf(e));
        if (v?.creation === true && v.decision !== 'ALIGNED') problems.push(`creation value not aligned: ${e.table}.${e.column}`);
      }
    } else if (sha256(canonical(after.content)) !== forward?.contentSha256) {
      problems.push('regenerated data does not equal the original forward manifest');
    }
    if (problems.length > 0) throw new Error(`Verification failed (${problems.slice(0, 20).join('; ')}).`);
    report.checks.push(
      'row counts, key sets, non-timestamp digests, NULL counts, domain figures unchanged',
      'timestamp digests equal the manifest mapping (excluded and other values unchanged)',
      'no new ordering violation; no PENDING notification newly deliverable; no expired credential usable again',
      mode === 'forward' ? 'nothing left to correct; corrected creation values aligned with UUIDv7' : 'forward state fully restored',
    );
    if (execute) {
      await client.query('COMMIT');
      report.committed = true;
    } else {
      await client.query('ROLLBACK');
      report.checks.push('dry run: rolled back');
    }
    return report;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/**
 * A manifest is bound to the database it was generated from: same name (verifyManifest) AND same database OID, so a
 * manifest of restaurant_test (or of a dropped and re-created database) can never be applied to restaurant_dev. Pure.
 */
export function assertManifestBinding(manifest: ManifestFile, identity: Pick<LiveIdentity, 'database' | 'databaseOid'>): void {
  if (manifest.database !== identity.database || manifest.meta.databaseOid === '' || manifest.meta.databaseOid !== identity.databaseOid) {
    throw new GuardError('Refusing: the manifest was not generated from this database (name or database OID differs).');
  }
}

function load(path: string, sha: string, database: string): ManifestFile {
  return verifyManifest(JSON.parse(readFileSync(path, 'utf8')) as unknown, sha, database);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      database: { type: 'string' },
      'confirm-database': { type: 'string' },
      manifest: { type: 'string' },
      sha256: { type: 'string' },
      'forward-manifest': { type: 'string' },
      'forward-sha256': { type: 'string' },
      execute: { type: 'boolean', default: false },
      'dev-remediation': { type: 'boolean', default: false },
    },
    strict: true,
  });
  const options = { devRemediation: values['dev-remediation'] };
  const database = assertTargetName(values.database ?? '', options);
  if (values['confirm-database'] !== database) throw new GuardError('--confirm-database must repeat --database exactly.');
  if (values.manifest === undefined || values.sha256 === undefined) throw new GuardError('--manifest and --sha256 are required.');
  const manifest = load(values.manifest, values.sha256, database);
  const forward =
    values['forward-manifest'] === undefined ? undefined : load(values['forward-manifest'], values['forward-sha256'] ?? '', database);
  const { client, identity } = await connectTarget('migrator', database, 'smtime-apply', options);
  try {
    assertManifestBinding(manifest, identity);
    if (forward !== undefined) assertManifestBinding(forward, identity);
    console.log(JSON.stringify(await applyManifest(client, database, manifest, forward, values.execute), null, 1));
  } finally {
    await client.end();
  }
}

if (process.argv[1] !== undefined && import.meta.filename.toLowerCase() === (await import('node:fs')).realpathSync(process.argv[1]).toLowerCase()) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'SM-TIME-01 apply failed.');
    process.exitCode = 1;
  }
}
