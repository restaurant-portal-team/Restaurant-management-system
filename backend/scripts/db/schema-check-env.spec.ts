/**
 * OFFLINE tests for the schema-check credential loader and strict URL validation (no database connection).
 * All URLs below are fake placeholders.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertDistinctFromProjectDatabases,
  assertNoPgEnvironmentOverrides,
  loadSchemaCheckTarget,
  parseSchemaCheckUrl,
  SchemaCheckConfigError,
} from './schema-check-env.ts';

const GOOD = 'postgresql://restaurant_schema_checker:s3cret%40pw@127.0.0.1:5432/restaurant_schema_check?schema=public';

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(SchemaCheckConfigError);
    return (error as Error).message;
  }
  throw new Error('expected a SchemaCheckConfigError');
}

describe('parseSchemaCheckUrl (strict)', () => {
  it('accepts the expected URL and returns explicit parts', () => {
    expect(parseSchemaCheckUrl(GOOD)).toEqual({
      url: GOOD,
      host: '127.0.0.1',
      port: 5432,
      user: 'restaurant_schema_checker',
      password: 's3cret@pw',
      database: 'restaurant_schema_check',
    });
    expect(parseSchemaCheckUrl(GOOD.replace(':5432', '')).port).toBe(5432);
  });

  it.each([
    ['restaurant_dev', GOOD.replace('/restaurant_schema_check?', '/restaurant_dev?')],
    ['restaurant-dev-shadow', GOOD.replace('/restaurant_schema_check?', '/restaurant-dev-shadow?')],
    ['restaurant_test', GOOD.replace('/restaurant_schema_check?', '/restaurant_test?')],
    ['postgres', GOOD.replace('/restaurant_schema_check?', '/postgres?')],
    ['no database', GOOD.replace('/restaurant_schema_check?', '/?')],
  ])('rejects the wrong database (%s)', (_label, url) => {
    expect(messageOf(() => parseSchemaCheckUrl(url))).toMatch(/must name the database restaurant_schema_check/);
  });

  it.each(['restaurant_app', 'restaurant_migrator', 'postgres', ''])('rejects the wrong user (%s)', (user) => {
    const url = GOOD.replace('restaurant_schema_checker:', `${user}:`);
    expect(messageOf(() => parseSchemaCheckUrl(url))).toMatch(/must connect as restaurant_schema_checker/);
  });

  it.each([
    ['host override', '&host=otherhost'],
    ['port override', '&port=6543'],
    ['user override', '&user=restaurant_migrator'],
    ['dbname override', '&dbname=restaurant_dev'],
    ['options (SET ROLE / search_path)', '&options=-c%20role%3Drestaurant_migrator'],
    ['sslmode', '&sslmode=disable'],
    ['service', '&service=prod'],
    ['duplicate schema', '&schema=public'],
  ])('rejects extra connection parameters (%s)', (_label, extra) => {
    expect(messageOf(() => parseSchemaCheckUrl(GOOD + extra))).toMatch(/exactly one query parameter/);
  });

  it('rejects a missing or different schema parameter', () => {
    expect(messageOf(() => parseSchemaCheckUrl(GOOD.replace('?schema=public', '')))).toMatch(/schema=public/);
    expect(messageOf(() => parseSchemaCheckUrl(GOOD.replace('schema=public', 'schema=other')))).toMatch(
      /schema=public/,
    );
  });

  it('rejects other schemes, fragments, whitespace, missing password, sockets and bad ports', () => {
    expect(messageOf(() => parseSchemaCheckUrl(GOOD.replace('postgresql:', 'mysql:')))).toMatch(/scheme/);
    expect(messageOf(() => parseSchemaCheckUrl(`${GOOD}#x`))).toMatch(/fragment/);
    expect(messageOf(() => parseSchemaCheckUrl(`${GOOD} extra`))).toMatch(/whitespace/);
    expect(messageOf(() => parseSchemaCheckUrl(GOOD.replace(':s3cret%40pw@', '@')))).toMatch(/password/);
    expect(messageOf(() => parseSchemaCheckUrl(GOOD.replace(':5432', ':99999')))).toMatch(/port|valid/);
    expect(messageOf(() => parseSchemaCheckUrl('not a url'))).toMatch(/whitespace|valid/);
  });

  it('never includes the password or URL in error messages', () => {
    const message = messageOf(() => parseSchemaCheckUrl(GOOD.replace('/restaurant_schema_check?', '/restaurant_dev?')));
    expect(message).not.toContain('s3cret');
    expect(message).not.toContain('127.0.0.1');
  });
});

describe('loadSchemaCheckTarget (file only, no process.env fallback)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'schema-check-env-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails closed when the file is missing, even if the variable is in process.env', () => {
    vi.stubEnv('SCHEMA_CHECK_DATABASE_URL', GOOD);
    try {
      expect(messageOf(() => loadSchemaCheckTarget(join(dir, '.env.schema-check')))).toMatch(/missing/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('fails closed when the variable is missing from the file', () => {
    const file = join(dir, '.env.schema-check');
    writeFileSync(file, `DATABASE_URL="${GOOD}"\n`);
    expect(messageOf(() => loadSchemaCheckTarget(file))).toMatch(/SCHEMA_CHECK_DATABASE_URL is missing/);
  });

  it('loads and validates the variable without copying it into process.env', () => {
    const file = join(dir, '.env.schema-check');
    writeFileSync(file, `SCHEMA_CHECK_DATABASE_URL="${GOOD}"\n`);
    expect(loadSchemaCheckTarget(file).database).toBe('restaurant_schema_check');
    expect(process.env.SCHEMA_CHECK_DATABASE_URL).toBeUndefined();
  });
});

describe('assertDistinctFromProjectDatabases (static)', () => {
  const target = parseSchemaCheckUrl(GOOD);

  it('accepts distinct project databases', () => {
    expect(() => {
      assertDistinctFromProjectDatabases(target, [
        { label: 'DATABASE_URL', url: 'postgresql://restaurant_app:x@localhost:5432/restaurant_dev' },
        {
          label: 'SHADOW_DATABASE_URL',
          url: 'postgresql://restaurant_migrator:x@localhost:5432/restaurant-dev-shadow',
        },
      ]);
    }).not.toThrow();
  });

  it('refuses when an existing project URL points at the schema-check database', () => {
    const message = messageOf(() => {
      assertDistinctFromProjectDatabases(target, [
        {
          label: 'MIGRATION_DATABASE_URL',
          url: 'postgresql://restaurant_migrator:x@localhost/restaurant_schema_check',
        },
      ]);
    });
    expect(message).toMatch(/MIGRATION_DATABASE_URL resolves to the schema-check database/);
  });
});

describe('assertNoPgEnvironmentOverrides', () => {
  it('refuses when node-postgres/libpq environment overrides are set', () => {
    expect(
      messageOf(() => {
        assertNoPgEnvironmentOverrides({ PGOPTIONS: '-c role=restaurant_migrator', PGHOST: 'x' });
      }),
    ).toMatch(/PGHOST, PGOPTIONS/);
  });

  it('accepts an environment without PG* variables', () => {
    expect(() => {
      assertNoPgEnvironmentOverrides({ PATH: '/bin', NODE_ENV: 'test' });
    }).not.toThrow();
  });
});
