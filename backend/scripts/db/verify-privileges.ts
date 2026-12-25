/**
 * npm run db:verify-privileges -- --target=dev|test [--snapshot-out=<file outside the repository>]
 *
 * Maintenance Phase 5: READ-ONLY, fail-closed comparison of a human-provisioned database with the privilege contract
 * (privilege-contract.ts). Connects as the runtime role restaurant_app with the DATABASE_URL credentials from
 * backend/.env (target test: same credentials, database name restaurant_test), verifies the connection identity,
 * and reads catalog facts inside BEGIN READ ONLY ... ROLLBACK. It never grants, revokes or writes anything.
 *
 * Exit codes: 0 exact match; 1 privilege drift; 2 usage, connection or identity error.
 * Output: names, privilege keywords and counts only - never URLs or passwords. --snapshot-out writes the same facts
 * as JSON (pre/post-migration evidence); it refuses a path inside the repository.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { BACKEND_ROOT } from './migration-env.ts';
import {
  comparePrivileges,
  MIGRATION_ROLE,
  RUNTIME_ROLE,
} from './privilege-contract.ts';
import { readSnapshotReadOnly } from './privilege-snapshot.ts';
import { safeErrorCode } from './safe-error.ts';

const TARGETS = { dev: 'restaurant_dev', test: 'restaurant_test' } as const;
type Target = keyof typeof TARGETS;
const REPOSITORY_ROOT = resolve(BACKEND_ROOT, '..');

function parseArgs(argv: readonly string[]): {
  target: Target;
  snapshotOut?: string;
} {
  let target: Target | undefined;
  let snapshotOut: string | undefined;
  for (const arg of argv) {
    const [key, value] = arg.split('=', 2);
    if (key === '--target' && (value === 'dev' || value === 'test'))
      target = value;
    else if (key === '--snapshot-out' && value) snapshotOut = resolve(value);
    else
      throw new Error(
        `Unknown or invalid argument: ${arg.split('=')[0] ?? ''}`,
      );
  }
  if (!target) throw new Error('--target=dev|test is required');
  if (snapshotOut !== undefined) {
    const inside = relative(REPOSITORY_ROOT, snapshotOut);
    if (!inside.startsWith('..') && !isAbsolute(inside))
      throw new Error('--snapshot-out must be outside the repository');
  }
  return snapshotOut === undefined ? { target } : { target, snapshotOut };
}

function runtimeUrl(database: string): string {
  const file = resolve(BACKEND_ROOT, '.env');
  const value = existsSync(file)
    ? parseEnv(readFileSync(file, 'utf8')).DATABASE_URL?.trim()
    : undefined;
  if (!value) throw new Error('DATABASE_URL (backend/.env) is required');
  const url = new URL(value);
  url.pathname = `/${database}`;
  return url.toString();
}

async function main(): Promise<number> {
  let options: ReturnType<typeof parseArgs>;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error: unknown) {
    console.error(
      `[db:verify-privileges] FAIL: ${error instanceof Error ? error.message : 'invalid arguments'}`,
    );
    return 2;
  }
  const database = TARGETS[options.target];
  const snapshot = await readSnapshotReadOnly(
    runtimeUrl(database),
    RUNTIME_ROLE,
    MIGRATION_ROLE,
    database,
  );
  if (options.snapshotOut) {
    writeFileSync(
      options.snapshotOut,
      `${JSON.stringify({ database, snapshot }, null, 2)}\n`,
      { flag: 'wx' },
    );
  }
  const differences = comparePrivileges(snapshot, {
    owner: MIGRATION_ROLE,
    mode: 'provisioned',
  });
  console.log(
    `\n[db:verify-privileges] ${database}: privilege contract (read-only)\n`,
  );
  for (const line of differences) console.log(`FAIL  ${line}`);
  console.log(
    differences.length === 0
      ? `PASS  ${String(snapshot.relations.length)} relations, ${String(snapshot.functions.length)} functions: exact match`
      : `\n${String(differences.length)} difference(s) from the contract.`,
  );
  return differences.length === 0 ? 0 : 1;
}

try {
  process.exitCode = await main();
} catch (error: unknown) {
  // Never print the raw error: driver errors can echo connection details.
  const message =
    error instanceof Error && error.message.startsWith('Privilege snapshot:')
      ? error.message
      : 'unexpected error';
  console.error(
    `[db:verify-privileges] FAIL: ${message} [${safeErrorCode(error)}]`,
  );
  process.exitCode = 2;
}
