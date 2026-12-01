/**
 * Disposable schema-check database credentials (F02 Gate C maintenance, human-approved 2026-12-01, R1/R4).
 *
 * - Reads ONLY backend/.env.schema-check (SCHEMA_CHECK_DATABASE_URL) with node:util.parseEnv into a private
 *   object. Values are never copied into process.env and there is NO process.env fallback: if the file is
 *   missing, everything that needs the schema-check database fails closed.
 * - The URL is validated strictly so that no connection parameter can redirect the connection to another
 *   database, role, server or schema (node-postgres and Prisma both honour query parameters such as
 *   host/port/user/dbname/options). Only `?schema=public` is accepted.
 * - The validated parts are handed to node-postgres as explicit fields, so pg never parses the URL itself.
 *
 * SECURITY: error messages never include URLs, user names, passwords or file contents.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { isSameDestination, parsePgDestination } from './destination.ts';
import { BACKEND_ROOT } from './migration-env.ts';

export const SCHEMA_CHECK_ENV_FILE = resolve(BACKEND_ROOT, '.env.schema-check');
export const SCHEMA_CHECK_DATABASE = 'restaurant_schema_check';
export const SCHEMA_CHECK_ROLE = 'restaurant_schema_checker';
export const SCHEMA_CHECK_SCHEMA = 'public';

export class SchemaCheckConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaCheckConfigError';
  }
}

export interface SchemaCheckTarget {
  /** The validated URL (for the Prisma config only; never printed). */
  url: string;
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

const LABEL = 'SCHEMA_CHECK_DATABASE_URL';

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new SchemaCheckConfigError(`${LABEL} contains invalid percent-encoding.`);
  }
}

/** Strict validation of the schema-check URL. Fails closed on anything unexpected. */
export function parseSchemaCheckUrl(raw: string): SchemaCheckTarget {
  const value = raw.trim();
  // eslint-disable-next-line no-control-regex -- deliberately rejecting control characters
  if (value === '' || /[\s\u0000-\u001f\u007f]/.test(value)) {
    throw new SchemaCheckConfigError(`${LABEL} must be a single non-empty URL without whitespace.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new SchemaCheckConfigError(`${LABEL} is not a valid PostgreSQL connection URL.`);
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new SchemaCheckConfigError(`${LABEL} must use the postgresql:// scheme.`);
  }
  if (parsed.hash !== '') throw new SchemaCheckConfigError(`${LABEL} must not contain a fragment.`);

  const user = decode(parsed.username);
  const password = decode(parsed.password);
  const database = decode(parsed.pathname.replace(/^\//, ''));
  const host = decode(parsed.hostname).replace(/^\[(.*)\]$/, '$1');

  if (user !== SCHEMA_CHECK_ROLE) throw new SchemaCheckConfigError(`${LABEL} must connect as ${SCHEMA_CHECK_ROLE}.`);
  if (password === '') throw new SchemaCheckConfigError(`${LABEL} must contain a password.`);
  if (database !== SCHEMA_CHECK_DATABASE) {
    throw new SchemaCheckConfigError(`${LABEL} must name the database ${SCHEMA_CHECK_DATABASE}.`);
  }
  if (host === '' || host.startsWith('/') || host.includes(',')) {
    throw new SchemaCheckConfigError(`${LABEL} must name exactly one TCP host.`);
  }
  if (parsed.port !== '' && !/^\d{1,5}$/.test(parsed.port)) {
    throw new SchemaCheckConfigError(`${LABEL} has an invalid port.`);
  }
  const port = parsed.port === '' ? 5432 : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SchemaCheckConfigError(`${LABEL} has an invalid port.`);
  }

  // Only ?schema=public is allowed: host, port, user, dbname, options, sslmode, service, ... could all override
  // the intended destination or session settings in libpq, node-postgres or Prisma.
  const keys = [...parsed.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== 'schema' || parsed.searchParams.get('schema') !== SCHEMA_CHECK_SCHEMA) {
    throw new SchemaCheckConfigError(`${LABEL} must have exactly one query parameter: schema=${SCHEMA_CHECK_SCHEMA}.`);
  }

  return { url: value, host, port, user, password, database };
}

/** Loads and validates SCHEMA_CHECK_DATABASE_URL from backend/.env.schema-check only. */
export function loadSchemaCheckTarget(filePath: string = SCHEMA_CHECK_ENV_FILE): SchemaCheckTarget {
  if (!existsSync(filePath)) {
    throw new SchemaCheckConfigError(
      'backend/.env.schema-check is missing (see backend/.env.schema-check.example). Refusing to run.',
    );
  }
  const raw = parseEnv(readFileSync(filePath, 'utf8')).SCHEMA_CHECK_DATABASE_URL;
  if (raw === undefined || raw.trim() === '') {
    throw new SchemaCheckConfigError(`${LABEL} is missing in backend/.env.schema-check. Refusing to run.`);
  }
  return parseSchemaCheckUrl(raw);
}

/** Reads one variable from a project env file without touching process.env (undefined if absent). */
function readEnvFileValue(fileName: string, key: string): string | undefined {
  const file = resolve(BACKEND_ROOT, fileName);
  if (!existsSync(file)) return undefined;
  const value = parseEnv(readFileSync(file, 'utf8'))[key]?.trim();
  return value === '' ? undefined : value;
}

/** URLs of the project's existing databases (runtime, migration, shadow), read from their env files only. */
export function projectDatabaseUrls(): { label: string; url: string }[] {
  const candidates = [
    { label: 'DATABASE_URL', url: readEnvFileValue('.env', 'DATABASE_URL') },
    { label: 'MIGRATION_DATABASE_URL', url: readEnvFileValue('.env.migrate', 'MIGRATION_DATABASE_URL') },
    { label: 'SHADOW_DATABASE_URL', url: readEnvFileValue('.env.migrate', 'SHADOW_DATABASE_URL') },
  ];
  return candidates.filter((c): c is { label: string; url: string } => c.url !== undefined);
}

/**
 * Static (offline) check: the schema-check destination must differ from every existing project database
 * destination, and no existing project URL may point at the schema-check database.
 */
export function assertDistinctFromProjectDatabases(
  target: SchemaCheckTarget,
  others: { label: string; url: string }[] = projectDatabaseUrls(),
): void {
  const mine = parsePgDestination(target.url, LABEL);
  for (const other of others) {
    const theirs = parsePgDestination(other.url, other.label);
    if (isSameDestination(mine, theirs) || theirs.database === SCHEMA_CHECK_DATABASE) {
      throw new SchemaCheckConfigError(
        `Refusing to run: ${other.label} resolves to the schema-check database; it must stay separate.`,
      );
    }
  }
}

/**
 * node-postgres falls back to PG* environment variables (PGOPTIONS, PGHOST, PGSSLMODE, ...) for any setting that
 * is not given explicitly, and some of them (e.g. PGOPTIONS=-c role=...) could change the session. Refuse to run
 * while any of them is set.
 */
export function assertNoPgEnvironmentOverrides(env: NodeJS.ProcessEnv = process.env): void {
  const names = Object.keys(env).filter((name) => /^PG[A-Z_]*$/i.test(name) && env[name] !== undefined);
  if (names.length > 0) {
    throw new SchemaCheckConfigError(
      `Refusing to run: PostgreSQL environment variables are set (${names.sort().join(', ')}). Unset them first.`,
    );
  }
}
