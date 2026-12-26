/**
 * Runs the locally installed Prisma CLI for the disposable schema-check database (R4).
 *
 * - Windows compatible without a shell: `node <backend>/node_modules/prisma/build/index.js ...` via execFile
 *   (process.execPath), shell: false. The entry point must resolve inside backend/node_modules/prisma and the
 *   installed package must be EXACTLY the approved patched CLI (name AND version) recorded in the fixed
 *   repository manifest backend/tools/prisma-lock/approved-prisma.json.
 * - The schema engine is never downloaded or copied from a cache: every run first verifies
 *   PRISMA_SCHEMA_ENGINE_BINARY with the approved tools/prisma-lock/engine-verify.mjs (approved platform
 *   detector, platform pin, file type, format, architecture, SHA-256, commit). Only a verified path can enter
 *   the child environment; a missing, invalid or unsupported engine is a hard failure.
 * - Always passes `--config prisma.schema-check.config.ts`; that config reads ONLY backend/.env.schema-check.
 * - The child environment is an ALLOWLIST: no DATABASE_URL / MIGRATION_DATABASE_URL / SHADOW_DATABASE_URL /
 *   SCHEMA_CHECK_DATABASE_URL, no PG* variables, no proxy variables and no inherited PRISMA_* variables
 *   (engine mirrors, download overrides, engine paths). Update checks and telemetry are disabled.
 * - The child can be aborted (AbortSignal) when the guarded lock connection is lost.
 * - Child output is NEVER printed. Failures are summarised as exit code + Prisma error codes (P####) only,
 *   so credentials, URLs, hashes, tokens or row data cannot leak into logs or assertion messages.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BACKEND_ROOT } from './migration-env.ts';

export const SCHEMA_CHECK_PRISMA_CONFIG = 'prisma.schema-check.config.ts';

/** Fixed repository trust root (never derived from cwd, arguments or the environment). */
const APPROVED_MANIFEST = join(BACKEND_ROOT, 'tools', 'prisma-lock', 'approved-prisma.json');
/** Existing approved engine verifier (platform detection + pins); reused, not reimplemented. */
const ENGINE_VERIFIER_URL = pathToFileURL(join(BACKEND_ROOT, 'tools', 'prisma-lock', 'engine-verify.mjs')).href;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const ownRecord = (parent: Record<string, unknown>, key: string): Record<string, unknown> | undefined => {
  const value = Object.hasOwn(parent, key) ? parent[key] : undefined;
  return isRecord(value) ? value : undefined;
};

const ownString = (parent: Record<string, unknown> | undefined, key: string): string | undefined => {
  if (parent === undefined || !Object.hasOwn(parent, key)) return undefined;
  const value = parent[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

export interface ApprovedPrismaCli {
  readonly name: string;
  readonly version: string;
}

/**
 * Pure validation of an already parsed approved-prisma.json (reads no file; exported for tests only).
 * The CLI identity must agree in three places: the node_modules/prisma placement, the approved package entry
 * (at the release version, inside the release scope) and the root devDependency alias specifier.
 */
export function approvedPrismaCliFrom(manifest: unknown): ApprovedPrismaCli {
  const invalid = (detail: string): never => {
    throw new Error(`Approved Prisma manifest is invalid: ${detail}. Refusing to run Prisma.`);
  };
  if (!isRecord(manifest)) return invalid('not an object');
  if (manifest.schema !== 'rms/prisma-lock-approved' || manifest.schemaVersion !== 1) invalid('unexpected schema');
  const release = ownRecord(manifest, 'release');
  const scope = ownString(release, 'scope');
  const version = ownString(release, 'version');
  if (scope === undefined || version === undefined) return invalid('release scope/version missing');
  const lockfile = ownRecord(manifest, 'lockfile');
  const placements = lockfile === undefined ? undefined : ownRecord(lockfile, 'privatePlacements');
  const name = ownString(placements, 'node_modules/prisma');
  if (!name?.startsWith(`${scope}/`)) return invalid('node_modules/prisma placement missing');
  const packages = ownRecord(manifest, 'packages');
  const entry = packages === undefined ? undefined : ownRecord(packages, name);
  if (ownString(entry, 'version') !== version) invalid('approved CLI package is not at the release version');
  const rootSpecs = lockfile === undefined ? undefined : ownRecord(lockfile, 'rootSpecs');
  const devDependencies = rootSpecs === undefined ? undefined : ownRecord(rootSpecs, 'devDependencies');
  if (ownString(devDependencies, 'prisma') !== `npm:${name}@${version}`) invalid('prisma alias specifier mismatch');
  return Object.freeze({ name, version });
}

/** Approved CLI identity from the FIXED repository manifest path (no injectable path). */
export function loadApprovedPrismaCli(): ApprovedPrismaCli {
  return approvedPrismaCliFrom(JSON.parse(readFileSync(APPROVED_MANIFEST, 'utf8')) as unknown);
}

type EngineVerifyOut = (ok: boolean, message: string) => boolean;
type EngineVerifyFn = (backendDir: string, out: EngineVerifyOut, env: NodeJS.ProcessEnv) => Promise<unknown>;

const isEngineVerifier = (value: unknown): value is { verifyEngine: EngineVerifyFn } =>
  isRecord(value) && typeof value.verifyEngine === 'function';

/** Opaque proof of verification: only objects created by verifySchemaEngine() are registered here. */
export interface VerifiedSchemaEngine {
  readonly path: string;
}
const verifiedEngines = new WeakSet<VerifiedSchemaEngine>();

/**
 * Verifies PRISMA_SCHEMA_ENGINE_BINARY with the approved engine-verify.mjs (fail closed). Throws when the
 * variable is missing, relative, not a regular file, a symlink, the wrong format/architecture, unpinned for
 * this platform, has the wrong SHA-256 or reports the wrong commit. The verifier receives only a snapshot
 * of the engine path (and SystemRoot for its own `--version` call), never the whole environment.
 */
export async function verifySchemaEngine(env: NodeJS.ProcessEnv = process.env): Promise<VerifiedSchemaEngine> {
  const enginePath = env.PRISMA_SCHEMA_ENGINE_BINARY;
  const snapshot: NodeJS.ProcessEnv = { PRISMA_SCHEMA_ENGINE_BINARY: enginePath, SystemRoot: env.SystemRoot };
  const failures: string[] = [];
  const out: EngineVerifyOut = (ok, message) => {
    if (!ok) failures.push(message);
    return ok;
  };
  let passed: unknown = false;
  try {
    const verifier: unknown = await import(/* @vite-ignore */ ENGINE_VERIFIER_URL);
    if (!isEngineVerifier(verifier)) throw new Error('approved engine verifier unavailable');
    passed = await verifier.verifyEngine(BACKEND_ROOT, out, snapshot);
  } catch (error) {
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : 'no code';
    failures.push(`engine verifier error (${code})`);
  }
  if (passed !== true || failures.length > 0 || typeof enginePath !== 'string') {
    throw new Error(
      `Schema engine verification failed; refusing to run Prisma (no download or cache fallback): ${
        failures.join('; ') || 'verifier did not pass'
      }`,
    );
  }
  const engine: VerifiedSchemaEngine = Object.freeze({ path: enginePath });
  verifiedEngines.add(engine);
  return engine;
}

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

/**
 * Minimal explicit child environment (allowlist; names compared case-insensitively for Windows).
 * PRISMA_SCHEMA_ENGINE_BINARY is NEVER copied from the parent: it is set only from a VerifiedSchemaEngine
 * created by verifySchemaEngine(); any other object (even with the same shape) is rejected.
 */
export function childEnvironment(
  parent: NodeJS.ProcessEnv = process.env,
  engine?: VerifiedSchemaEngine,
): NodeJS.ProcessEnv {
  if (engine !== undefined && !verifiedEngines.has(engine)) {
    throw new Error('Schema engine was not verified by verifySchemaEngine(). Refusing to pass it to Prisma.');
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(parent)) {
    if (value !== undefined && ALLOWED_ENV.has(name.toUpperCase())) env[name] = value;
  }
  env.NODE_ENV = 'test';
  env.CHECKPOINT_DISABLE = '1';
  env.PRISMA_HIDE_UPDATE_MESSAGE = '1';
  env.NO_COLOR = '1';
  if (engine !== undefined) env.PRISMA_SCHEMA_ENGINE_BINARY = engine.path;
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
  const approved = loadApprovedPrismaCli();
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as unknown;
  if (!isRecord(pkg) || pkg.name !== approved.name || pkg.version !== approved.version) {
    throw new Error(`Local Prisma CLI is not the approved ${approved.name}@${approved.version}. Refusing to run.`);
  }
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

export async function runPrisma(args: string[], signal: AbortSignal, timeoutMs = 180_000): Promise<PrismaRun> {
  const entry = prismaEntryPoint();
  // Re-verified immediately before every run (no cached verification between runs).
  const engine = await verifySchemaEngine();
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [entry, ...args, '--config', SCHEMA_CHECK_PRISMA_CONFIG],
      {
        cwd: BACKEND_ROOT,
        env: childEnvironment(process.env, engine),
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
