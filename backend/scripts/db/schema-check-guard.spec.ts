/**
 * OFFLINE negative tests for the schema-check live guard (fake facts and a fake client; no database).
 */
import type { DatabaseIdentity } from './identity.ts';
import {
  assertGuard,
  createSchemaCheckClient,
  DATABASE_MARKER,
  evaluateGuard,
  type GuardFacts,
  type Queryable,
  resetPublicSchema,
  SchemaCheckGuardError,
} from './schema-check-guard.ts';
import { parseSchemaCheckUrl } from './schema-check-env.ts';

const DEV: DatabaseIdentity = {
  database: 'restaurant_dev',
  databaseOid: '16400',
  startedAt: '2026-12-01 09:00:00.123456+05',
  serverPort: 5432,
  role: 'restaurant_app',
};

const SAFE: GuardFacts = {
  database: 'restaurant_schema_check',
  currentUser: 'restaurant_schema_checker',
  sessionUser: 'restaurant_schema_checker',
  databaseOid: '16900',
  databaseOwner: 'restaurant_schema_checker',
  marker: DATABASE_MARKER,
  startedAt: DEV.startedAt,
  serverPort: 5432,
  rolsuper: false,
  rolcreatedb: false,
  rolcreaterole: false,
  rolreplication: false,
  rolbypassrls: false,
  rolinherit: false,
  memberships: 0,
  connectableDatabases: ['postgres', 'template0', 'template1'],
  extraSchemas: [],
};

const facts = (overrides: Partial<GuardFacts>): GuardFacts => ({ ...SAFE, ...overrides });

describe('evaluateGuard', () => {
  it('accepts the expected disposable database and least-privilege role', () => {
    expect(evaluateGuard(SAFE, DEV)).toEqual([]);
  });

  it.each(['restaurant_dev', 'restaurant-dev-shadow', 'restaurant_test', 'postgres'])(
    'refuses the wrong database %s',
    (database) => {
      expect(evaluateGuard(facts({ database }), DEV).join('|')).toMatch(/not restaurant_schema_check/);
    },
  );

  it.each(['restaurant_app', 'restaurant_migrator', 'postgres'])('refuses the wrong role %s', (role) => {
    const violations = evaluateGuard(facts({ currentUser: role, sessionUser: role }), DEV).join('|');
    expect(violations).toMatch(/current_user is not restaurant_schema_checker/);
    expect(violations).toMatch(/session_user is not restaurant_schema_checker/);
  });

  it('refuses SET ROLE (current_user differs from session_user)', () => {
    expect(evaluateGuard(facts({ currentUser: 'restaurant_migrator' }), DEV).join('|')).toMatch(/SET ROLE/);
  });

  it('refuses a missing or wrong marker and a foreign database owner', () => {
    expect(evaluateGuard(facts({ marker: null }), DEV).join('|')).toMatch(/marker/);
    expect(evaluateGuard(facts({ marker: 'something else' }), DEV).join('|')).toMatch(/marker/);
    expect(evaluateGuard(facts({ databaseOwner: 'restaurant_migrator' }), DEV).join('|')).toMatch(/owner/);
  });

  it.each([
    ['rolsuper', 'SUPERUSER'],
    ['rolcreatedb', 'CREATEDB'],
    ['rolcreaterole', 'CREATEROLE'],
    ['rolreplication', 'REPLICATION'],
    ['rolbypassrls', 'BYPASSRLS'],
    ['rolinherit', 'INHERIT'],
  ] as const)('refuses a role with %s', (attribute, label) => {
    expect(evaluateGuard(facts({ [attribute]: true }), DEV)).toContain(`role has ${label}`);
  });

  it('refuses role memberships', () => {
    expect(evaluateGuard(facts({ memberships: 1 }), DEV)).toContain('role is a member of another role');
  });

  it.each(['restaurant_dev', 'restaurant-dev-shadow', 'restaurant_test', 'some_future_db'])(
    'refuses effective CONNECT to %s',
    (other) => {
      const violations = evaluateGuard(facts({ connectableDatabases: ['postgres', other] }), DEV).join('|');
      expect(violations).toMatch(new RegExp(`can CONNECT to other databases: ${other}`));
    },
  );

  it('refuses unexpected schemas', () => {
    expect(evaluateGuard(facts({ extraSchemas: ['leftover'] }), DEV).join('|')).toMatch(/unexpected schemas/);
  });

  it('refuses a different cluster and an OID collision with restaurant_dev', () => {
    expect(evaluateGuard(facts({ startedAt: '2026-11-01 00:00:00+05' }), DEV).join('|')).toMatch(/cluster/);
    expect(evaluateGuard(facts({ serverPort: 5433 }), DEV).join('|')).toMatch(/cluster/);
    expect(evaluateGuard(facts({ databaseOid: DEV.databaseOid }), DEV).join('|')).toMatch(/is restaurant_dev/);
  });

  it('refuses empty identity values, a missing row and a missing reference', () => {
    expect(evaluateGuard(facts({ databaseOid: '', startedAt: '' }), DEV).join('|')).toMatch(/database OID is empty/);
    expect(evaluateGuard(null, DEV)).toEqual(['identity query returned no row']);
    expect(evaluateGuard(SAFE, null)).toEqual(['restaurant_dev reference identity is unavailable']);
  });
});

function fakeClient(row: Record<string, unknown> | null, failOn?: RegExp): Queryable & { sql: string[] } {
  const sql: string[] = [];
  const query = (text: string): Promise<{ rows: unknown[] }> => {
    sql.push(text.trim().split(/\s+/).slice(0, 3).join(' '));
    if (failOn?.test(text)) return Promise.reject(new Error('boom'));
    if (text.includes('current_database()')) return Promise.resolve({ rows: row === null ? [] : [row] });
    return Promise.resolve({ rows: [] });
  };
  return { query: query as unknown as Queryable['query'], sql };
}

const SAFE_ROW = {
  database: SAFE.database,
  current_user_name: SAFE.currentUser,
  session_user_name: SAFE.sessionUser,
  database_oid: SAFE.databaseOid,
  database_owner: SAFE.databaseOwner,
  marker: SAFE.marker,
  started_at: SAFE.startedAt,
  server_port: SAFE.serverPort,
  rolsuper: false,
  rolcreatedb: false,
  rolcreaterole: false,
  rolreplication: false,
  rolbypassrls: false,
  rolinherit: false,
  memberships: 0,
  connectable_databases: ['postgres'],
  extra_schemas: [],
};

describe('assertGuard / resetPublicSchema (fake client)', () => {
  it('throws SchemaCheckGuardError on a wrong database and never issues DDL', async () => {
    const client = fakeClient({ ...SAFE_ROW, database: 'restaurant_dev' });
    await expect(resetPublicSchema(client, DEV)).rejects.toBeInstanceOf(SchemaCheckGuardError);
    expect(client.sql.some((s) => s.startsWith('DROP') || s.startsWith('CREATE'))).toBe(false);
    expect(client.sql.at(-1)).toBe('ROLLBACK');
  });

  it('fails closed when the identity query errors or returns no row', async () => {
    await expect(assertGuard(fakeClient(SAFE_ROW, /current_database/), DEV)).rejects.toThrow(/identity query failed/);
    await expect(assertGuard(fakeClient(null), DEV)).rejects.toThrow(/returned no row/);
  });

  it('re-runs the guard inside one transaction before DROP/CREATE SCHEMA and commits only on success', async () => {
    const client = fakeClient(SAFE_ROW);
    await resetPublicSchema(client, DEV);
    expect(client.sql).toEqual([
      'BEGIN',
      'SELECT current_database()::text AS',
      'SET LOCAL lock_timeout',
      'DROP SCHEMA public',
      'CREATE SCHEMA public',
      'COMMIT',
    ]);
  });

  it('rolls back when the DDL fails', async () => {
    const client = fakeClient(SAFE_ROW, /CREATE SCHEMA/);
    await expect(resetPublicSchema(client, DEV)).rejects.toThrow('boom');
    expect(client.sql.at(-1)).toBe('ROLLBACK');
    expect(client.sql).not.toContain('COMMIT');
  });
});

describe('createSchemaCheckClient', () => {
  it('passes explicit validated fields to node-postgres (the URL is never parsed by pg)', () => {
    const target = parseSchemaCheckUrl(
      'postgresql://restaurant_schema_checker:pw@127.0.0.1:5432/restaurant_schema_check?schema=public',
    );
    const client = createSchemaCheckClient(target, 'unit-test');
    expect({ host: client.host, port: client.port, user: client.user, database: client.database }).toEqual({
      host: '127.0.0.1',
      port: 5432,
      user: 'restaurant_schema_checker',
      database: 'restaurant_schema_check',
    });
  });
});
