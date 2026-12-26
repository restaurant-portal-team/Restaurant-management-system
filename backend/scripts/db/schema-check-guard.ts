/**
 * Live safety guard for the disposable schema-check database (F02 Gate C maintenance, human-approved 2026-12-01).
 *
 * Before ANY DDL the guard reads facts from the server itself and refuses (fails closed) unless ALL hold:
 *   - current_database() = restaurant_schema_check, owned by restaurant_schema_checker, carrying the
 *     database marker comment 'rmp:disposable-schema-check';
 *   - current_user = session_user = restaurant_schema_checker (no SET ROLE / role switching);
 *   - the role has no SUPERUSER / CREATEDB / CREATEROLE / REPLICATION / BYPASSRLS / INHERIT and is a member of
 *     no other role;
 *   - the role has no effective CONNECT (directly or via PUBLIC) on any database except its own and the
 *     PostgreSQL maintenance databases postgres/template0/template1 (known default, documented limitation);
 *   - no non-system schema other than public exists;
 *   - the database is on the same PostgreSQL cluster as restaurant_dev but is NOT restaurant_dev (OID differs).
 *
 * Connection-string validation alone is not trusted: these checks run against the live server, again inside
 * the reset transaction, and after Prisma has run.
 *
 * Violation messages contain only check names and database/role names, never URLs, passwords or row data.
 */
import pg from 'pg';
import { UTC_SESSION_OPTIONS } from '../../src/prisma/utc-session.ts';
import type { DatabaseIdentity } from './identity.ts';
import { SCHEMA_CHECK_DATABASE, SCHEMA_CHECK_ROLE, type SchemaCheckTarget } from './schema-check-env.ts';

export const DATABASE_MARKER = 'rmp:disposable-schema-check';
export const PROTECTED_DATABASES = ['restaurant_dev', 'restaurant-dev-shadow', 'restaurant_test'] as const;
/** Connectable through PUBLIC by PostgreSQL default; changing that needs separate human approval. */
export const MAINTENANCE_DATABASES = ['postgres', 'template0', 'template1'] as const;
/**
 * Session-level advisory lock (two-int key space). Prisma Migrate uses a single bigint key, so the keys
 * cannot collide.
 */
export const SCHEMA_CHECK_LOCK: readonly [number, number] = [20261201, 7];

export class SchemaCheckGuardError extends Error {
  readonly violations: string[];

  constructor(violations: string[]) {
    super(`Schema-check guard refused to run: ${violations.join('; ')}`);
    this.name = 'SchemaCheckGuardError';
    this.violations = violations;
  }
}

export interface GuardFacts {
  database: string;
  currentUser: string;
  sessionUser: string;
  databaseOid: string;
  databaseOwner: string;
  marker: string | null;
  startedAt: string;
  serverPort: number | null;
  rolsuper: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  rolreplication: boolean;
  rolbypassrls: boolean;
  rolinherit: boolean;
  memberships: number;
  connectableDatabases: string[];
  extraSchemas: string[];
}

export const GUARD_SQL = `
  SELECT current_database()::text                                AS database,
         current_user::text                                      AS current_user_name,
         session_user::text                                      AS session_user_name,
         d.oid::text                                             AS database_oid,
         pg_get_userbyid(d.datdba)::text                         AS database_owner,
         shobj_description(d.oid, 'pg_database')                 AS marker,
         pg_postmaster_start_time()::text                        AS started_at,
         inet_server_port()                                      AS server_port,
         r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls, r.rolinherit,
         (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships,
         ARRAY(SELECT o.datname::text FROM pg_database o
                WHERE o.oid <> d.oid AND has_database_privilege(r.oid, o.oid, 'CONNECT')
                ORDER BY 1)                                      AS connectable_databases,
         ARRAY(SELECT n.nspname::text FROM pg_namespace n
                WHERE n.nspname NOT IN ('public', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
                ORDER BY 1)                                      AS extra_schemas
    FROM pg_database d, pg_roles r
   WHERE d.datname = current_database() AND r.rolname = current_user`;

interface GuardRow {
  database: string;
  current_user_name: string;
  session_user_name: string;
  database_oid: string;
  database_owner: string;
  marker: string | null;
  started_at: string;
  server_port: number | null;
  rolsuper: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  rolreplication: boolean;
  rolbypassrls: boolean;
  rolinherit: boolean;
  memberships: number;
  connectable_databases: string[];
  extra_schemas: string[];
}

export interface Queryable {
  query: pg.Client['query'];
}

export async function readGuardFacts(client: Queryable): Promise<GuardFacts | null> {
  const result = await client.query<GuardRow>(GUARD_SQL);
  const row = result.rows[0];
  if (!row) return null;
  return {
    database: row.database,
    currentUser: row.current_user_name,
    sessionUser: row.session_user_name,
    databaseOid: row.database_oid,
    databaseOwner: row.database_owner,
    marker: row.marker,
    startedAt: row.started_at,
    serverPort: row.server_port,
    rolsuper: row.rolsuper,
    rolcreatedb: row.rolcreatedb,
    rolcreaterole: row.rolcreaterole,
    rolreplication: row.rolreplication,
    rolbypassrls: row.rolbypassrls,
    rolinherit: row.rolinherit,
    memberships: row.memberships,
    connectableDatabases: row.connectable_databases,
    extraSchemas: row.extra_schemas,
  };
}

/** Pure evaluation of the guard facts. Returns the list of violations (empty = safe). */
export function evaluateGuard(facts: GuardFacts | null, dev: DatabaseIdentity | null): string[] {
  if (facts === null) return ['identity query returned no row'];
  if (dev === null) return ['restaurant_dev reference identity is unavailable'];
  const v: string[] = [];
  const required: [unknown, string][] = [
    [facts.database, 'database'],
    [facts.currentUser, 'current_user'],
    [facts.sessionUser, 'session_user'],
    [facts.databaseOid, 'database OID'],
    [facts.startedAt, 'server start time'],
  ];
  for (const [value, name] of required) {
    if (typeof value !== 'string' || value === '') v.push(`${name} is empty`);
  }
  if (facts.database !== SCHEMA_CHECK_DATABASE) v.push(`database is "${facts.database}", not ${SCHEMA_CHECK_DATABASE}`);
  if ((PROTECTED_DATABASES as readonly string[]).includes(facts.database)) v.push('connected to a protected database');
  if (facts.currentUser !== SCHEMA_CHECK_ROLE) v.push(`current_user is not ${SCHEMA_CHECK_ROLE}`);
  if (facts.sessionUser !== SCHEMA_CHECK_ROLE) v.push(`session_user is not ${SCHEMA_CHECK_ROLE}`);
  if (facts.currentUser !== facts.sessionUser) v.push('current_user differs from session_user (SET ROLE)');
  if (facts.databaseOwner !== SCHEMA_CHECK_ROLE) v.push(`database owner is not ${SCHEMA_CHECK_ROLE}`);
  if (facts.marker !== DATABASE_MARKER) v.push('database marker comment is missing or wrong');
  const attributes: [boolean, string][] = [
    [facts.rolsuper, 'SUPERUSER'],
    [facts.rolcreatedb, 'CREATEDB'],
    [facts.rolcreaterole, 'CREATEROLE'],
    [facts.rolreplication, 'REPLICATION'],
    [facts.rolbypassrls, 'BYPASSRLS'],
    [facts.rolinherit, 'INHERIT'],
  ];
  for (const [enabled, name] of attributes) {
    // Values come from the database: anything other than an explicit false (e.g. NULL) fails closed.
    if ((enabled as boolean | null) !== false) v.push(`role has ${name}`);
  }
  if (facts.memberships !== 0) v.push('role is a member of another role');
  const unexpected = facts.connectableDatabases.filter(
    (name) => !(MAINTENANCE_DATABASES as readonly string[]).includes(name),
  );
  if (unexpected.length > 0) v.push(`role can CONNECT to other databases: ${unexpected.join(', ')}`);
  if (facts.extraSchemas.length > 0) v.push(`unexpected schemas present: ${facts.extraSchemas.join(', ')}`);
  if (facts.startedAt !== dev.startedAt || facts.serverPort !== dev.serverPort) {
    v.push('not the same PostgreSQL cluster as restaurant_dev');
  }
  if (facts.databaseOid === dev.databaseOid || facts.database === dev.database) v.push('database is restaurant_dev');
  return v;
}

/** Reads the live facts and throws SchemaCheckGuardError unless every check passes. */
export async function assertGuard(client: Queryable, dev: DatabaseIdentity): Promise<GuardFacts> {
  let facts: GuardFacts | null;
  try {
    facts = await readGuardFacts(client);
  } catch {
    throw new SchemaCheckGuardError(['identity query failed']);
  }
  const violations = evaluateGuard(facts, dev);
  if (violations.length > 0 || facts === null) throw new SchemaCheckGuardError(violations);
  return facts;
}

/** Dedicated node-postgres client built from the validated parts (pg never parses the URL). */
export function createSchemaCheckClient(
  target: SchemaCheckTarget,
  applicationName: string,
  database: string = target.database,
): pg.Client {
  return new pg.Client({
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    database,
    application_name: applicationName,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 60_000,
    options: UTC_SESSION_OPTIONS,
  });
}

export async function tryAcquireSchemaCheckLock(client: Queryable): Promise<boolean> {
  const result = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1, $2) AS ok', [
    ...SCHEMA_CHECK_LOCK,
  ]);
  return result.rows[0]?.ok === true;
}

export async function releaseSchemaCheckLock(client: Queryable): Promise<void> {
  await client.query('SELECT pg_advisory_unlock($1, $2)', [...SCHEMA_CHECK_LOCK]);
}

/**
 * Drops and re-creates the public schema in ONE transaction, re-running the guard inside it first.
 * If anything fails the transaction is rolled back and nothing changes.
 */
export async function resetPublicSchema(client: Queryable, dev: DatabaseIdentity): Promise<void> {
  await client.query('BEGIN');
  try {
    await assertGuard(client, dev);
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query('DROP SCHEMA public CASCADE');
    await client.query('CREATE SCHEMA public');
    await client.query('COMMIT');
  } catch (error: unknown) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}
