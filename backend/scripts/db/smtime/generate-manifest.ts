/**
 * SM-TIME-01 Gate D1: READ-ONLY manifest generator.
 *
 *   node scripts/db/smtime/generate-manifest.ts --database restaurant_test --role app --out <dir outside the repo>
 *   node scripts/db/smtime/generate-manifest.ts --reverse <forward manifest> --forward-sha256 <hex> --out <dir>
 *
 * Forward: verified identity and role, then ONE `REPEATABLE READ READ ONLY` transaction (always rolled back); writes
 * smtime-manifest-<database>-<content sha 12>.json (never overwrites) and prints counts and hashes only.
 * Reverse: offline; verifies the forward manifest and writes its exact inverse (no database connection).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { collect, deriveReverse, sealManifest, verifyManifest, type ManifestFile } from './manifest.ts';
import { assertOutsideRepository, assertRoleKey, assertTargetName, connectTarget, GuardError, type TargetOptions } from './target.ts';

function write(dir: string, name: string, file: ManifestFile): string {
  const path = join(assertOutsideRepository(dir), name);
  writeFileSync(path, `${JSON.stringify(file, null, 1)}\n`, { flag: 'wx', mode: 0o600 });
  return path;
}

function summary(file: ManifestFile, path: string): void {
  const lines = [`manifest: ${path}`, `kind: ${file.kind}  database: ${file.database}`, `sha256: ${file.sha256}`, `contentSha256: ${file.contentSha256}`];
  lines.push(`entries (to change): ${String(file.entries.length)}  excluded: ${String(file.excluded.length)}`);
  for (const [table, t] of Object.entries(file.counts)) {
    const cols = Object.entries(t.columns)
      .map(([c, n]) => `${c} C${String(n.correct)}/A${String(n.aligned)}/X${String(n.excluded)}/N${String(n.null)}`)
      .join('  ');
    lines.push(`  ${table} rows=${String(t.rows)}: ${cols}`);
  }
  const reasons = new Map<string, number>();
  for (const x of file.excluded) reasons.set(`${x.table}.${x.column} ${x.reason}`, (reasons.get(`${x.table}.${x.column} ${x.reason}`) ?? 0) + 1);
  for (const [r, n] of reasons) lines.push(`  excluded ${r}: ${String(n)}`);
  console.log(lines.join('\n'));
}

async function forward(database: string, role: string, out: string, options: TargetOptions): Promise<void> {
  const db = assertTargetName(database, options);
  assertOutsideRepository(out);
  const { client, identity } = await connectTarget(assertRoleKey(role), db, 'smtime-manifest-generator', options);
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const at = await client.query<{ t: string }>(`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`);
    const { content } = await collect(client, db);
    await client.query('ROLLBACK');
    const file = sealManifest(content, { generatedAt: at.rows[0]?.t ?? '', generatedBy: identity.role, databaseOid: identity.databaseOid });
    summary(file, write(out, `smtime-manifest-${db}-${file.contentSha256.slice(0, 12)}.json`, file));
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

function reverse(forwardPath: string, forwardSha: string, out: string, options: TargetOptions): void {
  const raw: unknown = JSON.parse(readFileSync(forwardPath, 'utf8'));
  const db = assertTargetName((raw as { database?: string }).database ?? '', options);
  const fwd = verifyManifest(raw, forwardSha, db);
  const file = sealManifest(deriveReverse(fwd), { ...fwd.meta, generatedBy: `reverse-of:${fwd.sha256}` });
  summary(file, write(out, `smtime-reverse-${db}-${file.contentSha256.slice(0, 12)}.json`, file));
}

const { values } = parseArgs({
  options: {
    database: { type: 'string' },
    role: { type: 'string', default: 'app' },
    out: { type: 'string' },
    reverse: { type: 'string' },
    'forward-sha256': { type: 'string' },
    'dev-remediation': { type: 'boolean', default: false },
  },
  strict: true,
});
try {
  if (values.out === undefined) throw new GuardError('--out <directory outside the repository> is required.');
  const options = { devRemediation: values['dev-remediation'] };
  if (values.reverse !== undefined) reverse(values.reverse, values['forward-sha256'] ?? '', values.out, options);
  else await forward(values.database ?? '', values.role, values.out, options);
} catch (error) {
  console.error(error instanceof GuardError || error instanceof Error ? error.message : 'Manifest generation failed.');
  process.exitCode = 1;
}
