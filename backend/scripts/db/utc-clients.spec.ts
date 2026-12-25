/** SM-TIME-01: every script database client opens its sessions with TimeZone=UTC (no connection is made here). */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { CONNECTION_OPTIONS_ERROR, UTC_SESSION_OPTIONS } from '../../src/prisma/utc-session.ts';
import { BACKEND_ROOT } from './migration-env.ts';
import { createClient } from './identity.ts';
import { createSchemaCheckClient } from './schema-check-guard.ts';

const params = (client: pg.Client) =>
  (client as unknown as { connectionParameters: { options?: string; database?: string; ssl?: unknown } })
    .connectionParameters;

describe('script database clients use UTC sessions (SM-TIME-01)', () => {
  it('identity/verify-roles client: UTC option; destination and TLS from the URL preserved', () => {
    const client = createClient('postgresql://restaurant_app:pw@127.0.0.1:5432/restaurant_dev?sslmode=require');
    expect(params(client).options).toBe(UTC_SESSION_OPTIONS);
    expect(params(client).database).toBe('restaurant_dev');
    expect(params(client).ssl).toBeTruthy();
    expect(() => createClient('postgresql://u:pw@h/db?options=-c%20TimeZone%3DAsia%2FKarachi')).toThrow(
      CONNECTION_OPTIONS_ERROR,
    );
  });

  it('schema-check client: UTC option with the validated destination', () => {
    const client = createSchemaCheckClient(
      { url: 'unused', host: '127.0.0.1', port: 5432, user: 'u', password: 'pw', database: 'restaurant_schema_check' },
      'test',
    );
    expect(params(client).options).toBe(UTC_SESSION_OPTIONS);
    expect(params(client).database).toBe('restaurant_schema_check');
  });

  it('bootstrap-owner and the database test helpers build UTC sessions and check them after connecting', () => {
    const read = (file: string) => readFileSync(resolve(BACKEND_ROOT, file), 'utf8');
    const bootstrap = read('scripts/auth/bootstrap-owner.ts');
    expect(bootstrap).toContain('...utcSessionConfig(url)');
    expect(bootstrap).toMatch(/await client\.connect\(\);\s+await assertUtcSession\(client\);/);
    const helpers = read('test/db/db-helpers.ts');
    expect(helpers.match(/\.\.\.utcSessionConfig\(/g)).toHaveLength(2);
    expect(helpers.match(/await assertUtcSession\(client\)/g)).toHaveLength(2);
    expect(read('test/db-isolated/isolated-db.ts')).toContain('utcPoolConfig(isolatedUrl()');
    expect(read('test/db/gate-c.db-spec.ts')).toContain('new PrismaPg(utcPoolConfig(runtimeUrl()))');
  });
});
