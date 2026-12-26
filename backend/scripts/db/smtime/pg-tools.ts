/**
 * SM-TIME-01 Gate D2 backup / restore wrappers. PREPARED IN D1; RUN ONLY AFTER SEPARATE HUMAN APPROVAL.
 *
 *   node scripts/db/smtime/pg-tools.ts version
 *   node scripts/db/smtime/pg-tools.ts dump    --out <dir outside the repo> [--database restaurant_test|restaurant_dev]
 *   node scripts/db/smtime/pg-tools.ts list    --file <dump> --sha256 <hex>
 *   node scripts/db/smtime/pg-tools.ts restore --file <dump> --sha256 <hex> [--database <marked rehearsal db>]
 *   restaurant_dev / restaurant_smtime_dev_rehearsal additionally need --dev-remediation (Gate F). A backup restores only
 *   into the rehearsal database of its own source (file name <source>-smtime-<stamp>.dump).
 *
 * The PostgreSQL 17 client programs are started WITHOUT a shell. The restaurant_migrator password is passed only in the
 * child's PGPASSWORD environment variable (read into memory from backend/.env.migrate); it is never printed, logged or
 * placed on a command line, and it is redacted from any program output. Before any dump or restore the live guard of
 * target.ts verifies database, owner, marker, role and PostgreSQL 17. A restore requires an EMPTY marked rehearsal
 * database and a backup whose SHA-256 equals the recorded value; it runs in a single transaction and stops at the first
 * error.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  assertOutsideRepository,
  connectTarget,
  GuardError,
  assertTargetName,
  REHEARSAL_DATABASE,
  rehearsalOf,
  sourceOfRehearsal,
  TEST_DATABASE,
  targetUrl,
  type TargetDatabase,
} from './target.ts';

export const DEFAULT_PG_BIN = 'C:\\Program Files\\PostgreSQL\\17\\bin';

/** Connection arguments and environment for a client program (pure; the password goes to env only). */
export function programConnection(url: string, database: TargetDatabase): { args: string[]; env: Record<string, string>; secret: string } {
  const u = new URL(url);
  const env: Record<string, string> = { PGPASSWORD: decodeURIComponent(u.password), PGAPPNAME: 'smtime-pg-tools', PGCONNECT_TIMEOUT: '10' };
  const sslmode = u.searchParams.get('sslmode');
  if (sslmode !== null) env.PGSSLMODE = sslmode;
  const args = ['--host', u.hostname.replace(/^\[|\]$/g, ''), '--port', u.port === '' ? '5432' : u.port, '--username', decodeURIComponent(u.username), '--no-password', '--dbname', database];
  return { args, env, secret: decodeURIComponent(u.password) };
}

function run(bin: string, program: string, args: string[], env: Record<string, string> = {}, secret = ''): string {
  const exe = join(bin, `${program}${process.platform === 'win32' ? '.exe' : ''}`);
  if (!existsSync(exe)) throw new GuardError(`${program} was not found in the PostgreSQL 17 bin directory.`);
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('PG')) clean[k] = v;
  const result = spawnSync(exe, args, { env: { ...clean, ...env }, encoding: 'utf8', shell: false, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const redact = (s: string) => (secret === '' ? s : s.split(secret).join('[REDACTED]'));
  if (result.status !== 0) throw new GuardError(`${program} failed (exit ${String(result.status)}): ${redact(result.stderr).slice(0, 2000)}`);
  return redact(result.stdout);
}

export async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function verifiedFile(path: string, sha: string): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new GuardError('--sha256 must be 64 lowercase hex characters.');
  assertOutsideRepository(path);
  if ((await fileSha256(path)) !== sha) throw new GuardError('The backup SHA-256 does not match the recorded value.');
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      file: { type: 'string' },
      sha256: { type: 'string' },
      database: { type: 'string' },
      'dev-remediation': { type: 'boolean', default: false },
      'pg-bin': { type: 'string', default: DEFAULT_PG_BIN },
    },
    strict: true,
  });
  const bin = values['pg-bin'];
  const opts = { devRemediation: values['dev-remediation'] };
  const command = positionals[0];
  if (command === 'version') {
    const versions = [run(bin, 'pg_dump', ['--version']).trim(), run(bin, 'pg_restore', ['--version']).trim()];
    if (!versions.every((v) => / 17\.\d+/.test(v))) throw new GuardError('PostgreSQL 17 client programs are required.');
    console.log(versions.join('\n'));
    return;
  }
  if (command === 'dump') {
    if (values.out === undefined) throw new GuardError('--out is required.');
    const dir = assertOutsideRepository(values.out);
    const source = assertTargetName(values.database ?? TEST_DATABASE, opts);
    rehearsalOf(source); // only a real source database (never a rehearsal database) is backed up
    const { client } = await connectTarget('migrator', source, 'smtime-pg-tools-preflight', opts);
    await client.end();
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const file = join(dir, `${source}-smtime-${stamp}.dump`);
    if (existsSync(file)) throw new GuardError('Refusing to overwrite an existing backup.');
    const conn = programConnection(targetUrl('migrator', source, undefined, opts), source);
    run(bin, 'pg_dump', [...conn.args, '--format=custom', '--serializable-deferrable', '--file', file], conn.env, conn.secret);
    const sha = await fileSha256(file);
    writeFileSync(`${file}.sha256`, `${sha}  ${file.split(/[\\/]/).pop() ?? ''}\n`, { flag: 'wx' });
    console.log(`backup: ${file}\nsize: ${String(statSync(file).size)} bytes\nsha256: ${sha}`);
    return;
  }
  if (command === 'list' || command === 'restore') {
    if (values.file === undefined || values.sha256 === undefined) throw new GuardError('--file and --sha256 are required.');
    await verifiedFile(values.file, values.sha256);
    if (command === 'list') {
      const list = run(bin, 'pg_restore', ['--list', values.file]);
      const listFile = `${values.file}.list.txt`;
      writeFileSync(listFile, list, { flag: 'wx' });
      const count = (kind: string) => list.split('\n').filter((l) => l.includes(` ${kind} `)).length;
      console.log(`list: ${listFile}\nTABLE ${String(count('TABLE'))}  TABLE DATA ${String(count('TABLE DATA'))}  SEQUENCE SET ${String(count('SEQUENCE SET'))}  CONSTRAINT ${String(count('CONSTRAINT'))}  ACL ${String(count('ACL'))}`);
      return;
    }
    const target = assertTargetName(values.database ?? REHEARSAL_DATABASE, opts);
    if (!(values.file.split(/[\\/]/).pop() ?? '').startsWith(`${sourceOfRehearsal(target)}-smtime-`)) {
      throw new GuardError('Refusing: the backup does not come from the source database of this rehearsal database.');
    }
    const { client } = await connectTarget('migrator', target, 'smtime-pg-tools-preflight', opts);
    try {
      const n = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = 'public'`,
      );
      if (n.rows[0]?.n !== '0') throw new GuardError('Refusing: the rehearsal database is not empty.');
    } finally {
      await client.end();
    }
    const conn = programConnection(targetUrl('migrator', target, undefined, opts), target);
    run(bin, 'pg_restore', [...conn.args, '--single-transaction', '--exit-on-error', values.file], conn.env, conn.secret);
    console.log(`restored into ${target} (single transaction, exit on error)`);
    return;
  }
  throw new GuardError('Usage: pg-tools.ts version | dump --out <dir> [--database <db>] | list --file <f> --sha256 <h> | restore --file <f> --sha256 <h> [--database <db>] [--dev-remediation]');
}

if (process.argv[1] !== undefined && import.meta.filename.toLowerCase() === (await import('node:fs')).realpathSync(process.argv[1]).toLowerCase()) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof GuardError ? error.message : 'SM-TIME-01 pg-tools failed.');
    process.exitCode = 1;
  }
}
