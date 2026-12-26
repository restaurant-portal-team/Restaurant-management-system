/**
 * SM-TIME-01 Gate D destination and role guards (fail closed; messages never contain URLs, user names or passwords).
 *
 * Allowed databases ONLY:
 *   - restaurant_test                 (the corrected database; must NOT carry the rehearsal marker)
 *   - restaurant_smtime_rehearsal     (disposable restore-rehearsal database; MUST carry the marker comment
 *                                      'rmp:disposable-smtime-rehearsal' and be owned by restaurant_migrator)
 * Gate F development remediation path (human-approved 2026-12-25), ONLY with an explicit devRemediation opt-in
 * (CLI --dev-remediation):
 *   - restaurant_dev                      (must carry no marker; the configured runtime/migration URL must itself name
 *                                          restaurant_dev, so no other server or database can be reached)
 *   - restaurant_smtime_dev_rehearsal     (disposable; MUST carry 'rmp:disposable-smtime-dev-rehearsal')
 * The shadow database, restaurant_schema_check, production and every other name are refused, statically (URL) and
 * live (current_database()). Each marker is valid only for its own rehearsal database.
 *
 * Roles: 'app' = restaurant_app (backend/.env DATABASE_URL, read-only manifest generation only);
 *        'migrator' = restaurant_migrator (backend/.env.migrate MIGRATION_DATABASE_URL; the only role allowed to apply
 *        a correction). Only the database name of the URL is replaced. Credentials are read into memory only.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { assertUtcSession, utcSessionConfig } from '../../../src/prisma/utc-session.ts';
import { isSameDestination, parsePgDestination } from '../destination.ts';
import { BACKEND_ROOT, loadMigrationEnv } from '../migration-env.ts';

export const TEST_DATABASE = 'restaurant_test';
export const REHEARSAL_DATABASE = 'restaurant_smtime_rehearsal';
export const REHEARSAL_MARKER = 'rmp:disposable-smtime-rehearsal';
export const DEV_DATABASE = 'restaurant_dev';
export const DEV_REHEARSAL_DATABASE = 'restaurant_smtime_dev_rehearsal';
export const DEV_REHEARSAL_MARKER = 'rmp:disposable-smtime-dev-rehearsal';
export const DEV_DATABASES = [DEV_DATABASE, DEV_REHEARSAL_DATABASE] as const;
export const ALLOWED_DATABASES = [TEST_DATABASE, REHEARSAL_DATABASE, ...DEV_DATABASES] as const;
const MARKERS = [REHEARSAL_MARKER, DEV_REHEARSAL_MARKER];
/** The only marker each database may (and must) carry; null = must carry none. */
export const EXPECTED_MARKER: Record<string, string | null> = {
  [TEST_DATABASE]: null,
  [REHEARSAL_DATABASE]: REHEARSAL_MARKER,
  [DEV_DATABASE]: null,
  [DEV_REHEARSAL_DATABASE]: DEV_REHEARSAL_MARKER,
};
export interface TargetOptions {
  /** Explicit opt-in for the Gate F development remediation path (restaurant_dev and its rehearsal database). */
  devRemediation?: boolean;
}
export const isDevDatabase = (name: string): boolean => (DEV_DATABASES as readonly string[]).includes(name);
/** Each source database restores only into its own disposable rehearsal database (and is compared only with it). */
export const REHEARSAL_FOR: Readonly<Record<string, TargetDatabase>> = {
  [TEST_DATABASE]: REHEARSAL_DATABASE,
  [DEV_DATABASE]: DEV_REHEARSAL_DATABASE,
};
export function rehearsalOf(source: TargetDatabase): TargetDatabase {
  const rehearsal = REHEARSAL_FOR[source];
  if (rehearsal === undefined) throw new GuardError('Refusing: a backup source must be restaurant_test or restaurant_dev.');
  return rehearsal;
}
export function sourceOfRehearsal(rehearsal: TargetDatabase): TargetDatabase {
  const entry = Object.entries(REHEARSAL_FOR).find(([, r]) => r === rehearsal);
  if (entry === undefined) throw new GuardError('Refusing: the restore target must be a disposable rehearsal database.');
  return entry[0] as TargetDatabase;
}
export type TargetDatabase = (typeof ALLOWED_DATABASES)[number];
export type RoleKey = 'app' | 'migrator';
export const ROLE_NAMES: Record<RoleKey, string> = { app: 'restaurant_app', migrator: 'restaurant_migrator' };
export const REPOSITORY_ROOT = resolve(BACKEND_ROOT, '..');

const FORBIDDEN_PARAMS = ['options', 'dbname', 'database', 'host', 'hostaddr', 'port', 'service', 'user'];

export class GuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GuardError';
  }
}

export function assertTargetName(name: string, options: TargetOptions = {}): TargetDatabase {
  if (!(ALLOWED_DATABASES as readonly string[]).includes(name)) {
    throw new GuardError(
      'Refusing: SM-TIME-01 allows only restaurant_test, restaurant_smtime_rehearsal, restaurant_dev or restaurant_smtime_dev_rehearsal.',
    );
  }
  if (isDevDatabase(name) && options.devRemediation !== true) {
    throw new GuardError('Refusing: restaurant_dev targets need the explicit development remediation opt-in (--dev-remediation).');
  }
  return name as TargetDatabase;
}

export function assertRoleKey(role: string): RoleKey {
  if (role !== 'app' && role !== 'migrator') throw new GuardError('Refusing: role must be "app" or "migrator".');
  return role;
}

function runtimeSourceUrl(): string | undefined {
  const file = resolve(BACKEND_ROOT, '.env');
  if (!existsSync(file)) return undefined;
  const value = parseEnv(readFileSync(file, 'utf8')).DATABASE_URL?.trim();
  return value === undefined || value === '' ? undefined : value;
}

/**
 * Builds the connection URL for (role, database) and applies the static guards. `sources` is injectable for tests.
 */
export function targetUrl(
  role: RoleKey,
  database: TargetDatabase,
  sources: { runtime?: string; migration?: string; shadow?: string } = {
    runtime: runtimeSourceUrl(),
    ...(() => {
      const env = loadMigrationEnv();
      return { migration: env.migrationUrl, shadow: env.shadowUrl };
    })(),
  },
  options: TargetOptions = {},
): string {
  assertTargetName(database, options);
  const source = role === 'app' ? sources.runtime : sources.migration;
  if (source === undefined) throw new GuardError(`Refusing: the ${ROLE_NAMES[role]} connection URL is not configured.`);
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw new GuardError('Refusing: the configured connection URL is not a valid URL.');
  }
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') throw new GuardError('Refusing: not a postgresql:// URL.');
  if (FORBIDDEN_PARAMS.some((p) => url.searchParams.has(p))) {
    throw new GuardError('Refusing: the connection URL carries a destination, user or options parameter.');
  }
  if (decodeURIComponent(url.username) !== ROLE_NAMES[role]) {
    throw new GuardError(`Refusing: the configured URL is not for ${ROLE_NAMES[role]}.`);
  }
  const dev = isDevDatabase(database);
  if (dev && parsePgDestination(source, 'source URL').database !== DEV_DATABASE) {
    throw new GuardError('Refusing: the development path needs a configured URL that names restaurant_dev.');
  }
  url.pathname = `/${database}`;
  const target = parsePgDestination(url.toString(), 'target URL');
  if (target.database !== database) throw new GuardError('Refusing: the target database name does not match.');
  for (const [label, other] of [['migration', sources.migration], ['shadow', sources.shadow], ['runtime', sources.runtime]] as const) {
    if (other === undefined) continue;
    // restaurant_dev IS the configured runtime/migration database: only that exact equality is allowed, never the shadow.
    if (database === DEV_DATABASE && label !== 'shadow') continue;
    if (isSameDestination(target, parsePgDestination(other, `${label} URL`))) {
      throw new GuardError(`Refusing: the target resolves to the configured ${label} database.`);
    }
  }
  return url.toString();
}

export interface LiveIdentity {
  database: string;
  databaseOid: string;
  owner: string;
  role: string;
  marker: string | null;
  serverVersion: string;
  timeZone: string;
}

export const IDENTITY_SQL = `
  SELECT current_database() AS database,
         d.oid::text AS database_oid,
         pg_get_userbyid(d.datdba)::text AS owner,
         current_user::text AS role,
         session_user::text AS session_role,
         shobj_description(d.oid, 'pg_database') AS marker,
         current_setting('server_version_num') AS server_version,
         current_setting('TimeZone') AS time_zone
    FROM pg_database d WHERE d.datname = current_database()`;

/** Live guard, pure part (testable): identity row against the expected database and role. */
export function checkIdentity(
  row: Record<string, string | null> | undefined,
  database: TargetDatabase,
  role: RoleKey,
): LiveIdentity {
  if (row === undefined) throw new GuardError('Refusing: the database identity could not be read.');
  if (row.database !== database) throw new GuardError('Refusing: connected to an unexpected database.');
  if (row.role !== ROLE_NAMES[role] || row.session_role !== ROLE_NAMES[role]) {
    throw new GuardError(`Refusing: the session is not ${ROLE_NAMES[role]} (current_user and session_user).`);
  }
  if (row.owner !== 'restaurant_migrator') throw new GuardError('Refusing: the database is not owned by restaurant_migrator.');
  const expectedMarker = EXPECTED_MARKER[database];
  if (expectedMarker === undefined) throw new GuardError('Refusing: unknown target database.');
  if (expectedMarker !== null && row.marker !== expectedMarker) {
    throw new GuardError('Refusing: the rehearsal database does not carry its own disposable marker comment.');
  }
  if (expectedMarker === null && MARKERS.includes(row.marker ?? "")) {
    throw new GuardError(`Refusing: ${database} carries a disposable rehearsal marker.`);
  }
  if (!/^17\d{4}$/.test(row.server_version ?? '')) throw new GuardError('Refusing: PostgreSQL 17 is required.');
  if (row.time_zone !== 'UTC') throw new GuardError('Refusing: the session time zone is not UTC.');
  return {
    database: row.database,
    databaseOid: row.database_oid ?? '',
    owner: row.owner,
    role: row.role,
    marker: row.marker ?? null,
    serverVersion: row.server_version ?? '',
    timeZone: row.time_zone,
  };
}

/** Connects with the UTC session option and the fail-closed live guard. */
export async function connectTarget(
  role: RoleKey,
  database: TargetDatabase,
  applicationName: string,
  options: TargetOptions = {},
): Promise<{ client: pg.Client; identity: LiveIdentity }> {
  const client = new pg.Client({ ...utcSessionConfig(targetUrl(role, database, undefined, options)), application_name: applicationName });
  try {
    await client.connect();
    await assertUtcSession(client);
    const result = await client.query<Record<string, string | null>>(IDENTITY_SQL);
    return { client, identity: checkIdentity(result.rows[0], database, role) };
  } catch (error) {
    await client.end().catch(() => undefined);
    if (error instanceof GuardError) throw error;
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'CONNECT_FAILED';
    throw new GuardError(`Refusing: could not open a verified ${database} session (${/^[A-Z0-9_]{1,40}$/.test(code) ? code : 'ERROR'}).`);
  }
}

/** Operational artifacts (manifests, backups, reports) must live outside the Git repository. */
export function assertOutsideRepository(path: string): string {
  const full = resolve(path);
  const root = REPOSITORY_ROOT.endsWith(sep) ? REPOSITORY_ROOT : REPOSITORY_ROOT + sep;
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (norm(full + sep).startsWith(norm(root)) || norm(full) === norm(REPOSITORY_ROOT)) {
    throw new GuardError('Refusing: SM-TIME-01 artifacts must be stored outside the Git repository.');
  }
  return full;
}
