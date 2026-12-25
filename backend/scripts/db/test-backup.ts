/**
 * npm run db:test:backup [-- --out-dir=<directory outside the repository>]
 *
 * Maintenance Phase 5: verified custom-format backup of the ISOLATED test database restaurant_test ONLY, taken by the
 * owner role restaurant_migrator (the runtime role cannot read _prisma_migrations). The npm script runs
 * db:assert-test-target (live identity, ownership and cluster guard) first; this file re-derives the URL through
 * the same static guard and never targets restaurant_dev or the shadow database.
 *
 * Steps (fail closed, nothing is deleted or overwritten): PostgreSQL 17 client tools only (pg_dump --version);
 * at least 1 GiB free on the output drive; pg_dump -Fc into a NEW file (refuses an existing name); SHA-256;
 * pg_restore --list must parse the archive and list TABLE DATA and ACL entries; a manifest (names, sizes, hash,
 * counts - no URL, user or password) is written beside it. Credentials reach the child processes only through their
 * environment (PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE), never on a command line or in output.
 * Default output directory: %USERPROFILE%\rms-maintenance\mp5.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { BACKEND_ROOT, loadMigrationEnv } from './migration-env.ts';
import { deriveTestMigrationUrl, TEST_DATABASE } from './test-target.ts';

const PG_BIN = process.env.PG17_BIN ?? 'C:\\Program Files\\PostgreSQL\\17\\bin';
const MIN_FREE_BYTES = 1024 ** 3;
const REPOSITORY_ROOT = resolve(BACKEND_ROOT, '..');

function fail(message: string): never {
  console.error(`[db:test:backup] FAIL: ${message}`);
  process.exit(1);
}

function outDir(argv: readonly string[]): string {
  const arg = argv.find((a) => a.startsWith('--out-dir='));
  const dir = resolve(arg ? arg.slice('--out-dir='.length) : join(homedir(), 'rms-maintenance', 'mp5'));
  const inside = relative(REPOSITORY_ROOT, dir);
  if (!inside.startsWith('..') && !isAbsolute(inside)) fail('the output directory must be outside the repository');
  return dir;
}

function childEnv(url: string): NodeJS.ProcessEnv {
  const u = new URL(url);
  // Only what the client tools need; no inherited PG* override can redirect them.
  return {
    SystemRoot: process.env.SystemRoot,
    PGHOST: decodeURIComponent(u.hostname),
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: TEST_DATABASE,
    PGSSLMODE: u.searchParams.get('sslmode') ?? 'prefer',
    PGAPPNAME: 'restaurant-portal-test-backup',
  };
}

function run(tool: string, args: string[], env: NodeJS.ProcessEnv): string {
  const result = spawnSync(join(PG_BIN, `${tool}.exe`), args, { env, encoding: 'utf8', shell: false, maxBuffer: 64 * 1024 ** 2 });
  if (result.error || result.status !== 0) fail(`${tool} failed (exit ${String(result.status)})`);
  return result.stdout;
}

function main(): void {
  const url = deriveTestMigrationUrl(loadMigrationEnv().migrationUrl);
  const env = childEnv(url);
  if (!run('pg_dump', ['--version'], env).includes('(PostgreSQL) 17.')) fail('pg_dump is not PostgreSQL 17');

  const dir = outDir(process.argv.slice(2));
  mkdirSync(dir, { recursive: true });
  const free = statfsSync(dir);
  if (free.bavail * free.bsize < MIN_FREE_BYTES) fail('less than 1 GiB free on the output drive');

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = join(dir, `${TEST_DATABASE}-${stamp}.dump`);
  if (existsSync(file)) fail('the backup file already exists');
  run('pg_dump', ['--format=custom', '--no-password', '--file', file], env);

  const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
  const listing = run('pg_restore', ['--list', file], { SystemRoot: process.env.SystemRoot }).split('\n');
  const count = (kind: string) => listing.filter((line) => line.includes(` ${kind} `)).length;
  const counts = { tableData: count('TABLE DATA'), acl: count('ACL'), defaultAcl: count('DEFAULT ACL') };
  if (counts.tableData < 17 || counts.acl === 0) fail('pg_restore --list does not show the expected table data and ACL entries');

  const manifest = { database: TEST_DATABASE, file, bytes: statSync(file).size, sha256, takenAt: new Date().toISOString(), counts };
  writeFileSync(`${file}.manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
  console.log(`[db:test:backup] PASS: ${file} sha256=${sha256} tableData=${String(counts.tableData)} acl=${String(counts.acl)}`);
}

main();
