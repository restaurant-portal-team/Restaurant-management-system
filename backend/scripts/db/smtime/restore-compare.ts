/**
 * SM-TIME-01 Gate D2: READ-ONLY comparison of restaurant_test and the restored rehearsal database (both as
 * restaurant_migrator, each in REPEATABLE READ READ ONLY transactions). PREPARED IN D1; RUN ONLY IN APPROVED D2.
 *
 *   node scripts/db/smtime/restore-compare.ts [--source restaurant_test | --source restaurant_dev --dev-remediation]
 *   (compares the source only with its own rehearsal database: restaurant_smtime_rehearsal / restaurant_smtime_dev_rehearsal)
 *
 * Compares: content fingerprint of every table (scripts/db/db-fingerprint.ts: per-row SHA-256 inside PostgreSQL),
 * columns/types/defaults, constraints, indexes, triggers, table owners and ACLs, schema ACL, default privileges and
 * sequence states. Prints only names of differing items (never data, digests or credentials). The database-level ACL is
 * reported separately (the rehearsal database is created without CONNECT for restaurant_app by design).
 */
import { parseArgs } from 'node:util';
import { changedTables, fingerprintDatabase, rowCounts } from '../db-fingerprint.ts';
import { sha256 } from './manifest.ts';
import { assertTargetName, connectTarget, rehearsalOf, TEST_DATABASE, type TargetDatabase, type TargetOptions } from './target.ts';

export const CATALOG_QUERIES: Record<string, string> = {
  columns: `SELECT table_name || '.' || column_name || ':' || data_type || ':' || coalesce(character_maximum_length::text, '') || ':'
              || coalesce(numeric_precision::text, '') || ',' || coalesce(numeric_scale::text, '') || ':' || is_nullable || ':'
              || coalesce(column_default, '') AS v FROM information_schema.columns WHERE table_schema = 'public'`,
  constraints: `SELECT conrelid::regclass::text || '.' || conname || ':' || pg_get_constraintdef(oid) AS v FROM pg_constraint
                 WHERE connamespace = 'public'::regnamespace`,
  indexes: `SELECT indexname || ':' || indexdef AS v FROM pg_indexes WHERE schemaname = 'public'`,
  triggers: `SELECT tgrelid::regclass::text || '.' || tgname AS v FROM pg_trigger WHERE NOT tgisinternal`,
  // Effective privileges (aclexplode over acldefault when NULL), so equivalent ACLs written differently compare equal.
  ownersAndAcls: `SELECT c.relname || ':' || c.relkind::text || ':' || pg_get_userbyid(c.relowner) || ':' || coalesce((
                    SELECT string_agg(pg_get_userbyid(a.grantee) || '=' || a.privilege_type || ':' || a.is_grantable::text, ',' ORDER BY pg_get_userbyid(a.grantee), a.privilege_type)
                      FROM aclexplode(coalesce(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END,
                                                                    c.relowner))) a), '') AS v
                    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace`,
  schemaAcl: `SELECT n.nspname || ':' || pg_get_userbyid(n.nspowner) || ':' || coalesce((
                SELECT string_agg(pg_get_userbyid(a.grantee) || '=' || a.privilege_type || ':' || a.is_grantable::text, ',' ORDER BY pg_get_userbyid(a.grantee), a.privilege_type)
                  FROM aclexplode(coalesce(n.nspacl, acldefault('n'::"char", n.nspowner))) a), '') AS v
                FROM pg_namespace n WHERE n.nspname = 'public'`,
  defaultAcls: `SELECT pg_get_userbyid(d.defaclrole) || ':' || coalesce(d.defaclnamespace::regnamespace::text, '') || ':'
                  || d.defaclobjtype::text || ':' || coalesce((
                  SELECT string_agg(pg_get_userbyid(a.grantee) || '=' || a.privilege_type || ':' || a.is_grantable::text, ',' ORDER BY pg_get_userbyid(a.grantee), a.privilege_type)
                    FROM aclexplode(d.defaclacl) a), '') AS v FROM pg_default_acl d`,
  sequences: `SELECT sequencename || ':' || coalesce(last_value::text, 'NULL') || ':' || increment_by AS v FROM pg_sequences WHERE schemaname = 'public'`,
  migrations: `SELECT migration_name || ':' || checksum || ':' || coalesce(finished_at::text, 'NULL') AS v FROM public._prisma_migrations`,
};

async function catalog(database: TargetDatabase, options: TargetOptions): Promise<{ items: Record<string, string>; datacl: string; fp: Awaited<ReturnType<typeof fingerprintDatabase>> }> {
  const { client } = await connectTarget('migrator', database, 'smtime-restore-compare', options);
  try {
    const fp = await fingerprintDatabase(client);
    const items: Record<string, string> = {};
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    for (const [name, sql] of Object.entries(CATALOG_QUERIES)) {
      const rows = (await client.query<{ v: string }>(sql)).rows.map((r) => r.v).sort();
      items[name] = sha256(rows.join('\n'));
    }
    const acl = await client.query<{ v: string | null }>(`SELECT datacl::text AS v FROM pg_database WHERE datname = current_database()`);
    await client.query('ROLLBACK');
    return { items, datacl: acl.rows[0]?.v ?? 'NULL', fp };
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { source: { type: 'string', default: TEST_DATABASE }, 'dev-remediation': { type: 'boolean', default: false } },
    strict: true,
  });
  const options = { devRemediation: values['dev-remediation'] };
  const sourceDb = assertTargetName(values.source, options);
  const source = await catalog(sourceDb, options);
  const restored = await catalog(rehearsalOf(sourceDb), options);
  const differing = Object.keys(CATALOG_QUERIES).filter((k) => source.items[k] !== restored.items[k]);
  const tables = changedTables(source.fp, restored.fp);
  console.log(JSON.stringify({
    tablesCompared: source.fp.size,
    rowCounts: rowCounts(source.fp),
    contentDifferences: tables,
    catalogDifferences: differing,
    databaseAclDiffers: source.datacl !== restored.datacl,
    result: tables.length === 0 && differing.length === 0 ? 'PASS' : 'FAIL',
  }, null, 1));
  if (tables.length > 0 || differing.length > 0) process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.filename.toLowerCase() === (await import('node:fs')).realpathSync(process.argv[1]).toLowerCase()) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error && error.name === 'GuardError' ? error.message : 'SM-TIME-01 restore comparison failed.');
    process.exitCode = 1;
  }
}
