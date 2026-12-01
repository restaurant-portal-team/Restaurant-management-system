/**
 * Runs the locally installed Prisma CLI for the disposable schema-check database (R4).
 *
 * - Windows compatible without a shell: `node <backend>/node_modules/prisma/build/index.js ...` via execFile
 *   (process.execPath), shell: false. The entry point must resolve inside backend/node_modules/prisma and the
 *   installed version must be the pinned 7.10.1.
 * - Always passes `--config prisma.schema-check.config.ts`; that config reads ONLY backend/.env.schema-check.
 * - The child environment is an ALLOWLIST: no DATABASE_URL / MIGRATION_DATABASE_URL / SHADOW_DATABASE_URL /
 *   SCHEMA_CHECK_DATABASE_URL and no PG* variables can be inherited. Update checks and telemetry are disabled.
 * - The child can be aborted (AbortSignal) when the guarded lock connection is lost.
 * - Child output is NEVER printed. Failures are summarised as exit code + Prisma error codes (P####) only,
 *   so credentials, URLs, hashes, tokens or row data cannot leak into logs or assertion messages.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { BACKEND_ROOT } from './migration-env.ts';

export const PRISMA_VERSION = '7.10.1';
export const SCHEMA_CHECK_PRISMA_CONFIG = 'prisma.schema-check.config.ts';

const ALLOWED_ENV = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
]);

/** Minimal explicit child environment (allowlist; names compared case-insensitively for Windows). */
export function childEnvironment(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(parent)) {
    if (value !== undefined && ALLOWED_ENV.has(name.toUpperCase())) env[name] = value;
  }
  env.NODE_ENV = 'test';
  env.CHECKPOINT_DISABLE = '1';
  env.PRISMA_HIDE_UPDATE_MESSAGE = '1';
  env.NO_COLOR = '1';
  return env;
}

/** Resolves and verifies the local Prisma CLI entry point. Throws if it is missing, redirected or unexpected. */
export function prismaEntryPoint(root: string = BACKEND_ROOT): string {
  const packageDir = resolve(root, 'node_modules', 'prisma');
  const entry = join(packageDir, 'build', 'index.js');
  if (!existsSync(entry)) throw new Error('Local Prisma CLI not found (backend/node_modules/prisma). Run npm ci.');
  const realPackage = realpathSync(packageDir);
  const realEntry = realpathSync(entry);
  const inside = relative(realPackage, realEntry);
  const samePath = (a: string, b: string): boolean =>
    process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (inside.startsWith('..') || inside.startsWith(sep) || !samePath(realPackage, packageDir)) {
    throw new Error('Local Prisma CLI resolves outside backend/node_modules/prisma. Refusing to run.');
  }
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as { version?: unknown };
  if (pkg.version !== PRISMA_VERSION) throw new Error(`Local Prisma CLI is not the pinned version ${PRISMA_VERSION}.`);
  return realEntry;
}

/** Credential-free summary of Prisma output: only Prisma error codes. */
export function summarizePrismaOutput(output: string): string {
  const codes = [...new Set(output.match(/\bP\d{4}\b/g) ?? [])].sort();
  return codes.length > 0 ? `Prisma error codes: ${codes.join(', ')}` : 'no Prisma error code reported';
}

export interface PrismaRun {
  exitCode: number | null;
  /** Kept in memory for parsing offline `--script` output only; never logged. */
  stdout: string;
  stderr: string;
  aborted: boolean;
}

export function runPrisma(args: string[], signal: AbortSignal, timeoutMs = 180_000): Promise<PrismaRun> {
  const entry = prismaEntryPoint();
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [entry, ...args, '--config', SCHEMA_CHECK_PRISMA_CONFIG],
      {
        cwd: BACKEND_ROOT,
        env: childEnvironment(),
        shell: false,
        windowsHide: true,
        signal,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        const aborted = signal.aborted || (error !== null && error.name === 'AbortError');
        let exitCode: number | null = 0;
        if (error !== null) exitCode = typeof error.code === 'number' ? error.code : null;
        resolvePromise({ exitCode, stdout, stderr, aborted });
      },
    );
  });
}

/** Table and enum names from an offline `prisma migrate diff --from-empty --to-schema --script` script. */
export function parseCreatedObjects(script: string): { tables: string[]; enums: string[] } {
  const tables = [...script.matchAll(/^CREATE TABLE "([^"]+)" \(/gm)].map((m) => m[1] ?? '');
  const enums = [...script.matchAll(/^CREATE TYPE "([^"]+)" AS ENUM/gm)].map((m) => m[1] ?? '');
  return { tables: tables.sort(), enums: enums.sort() };
}
