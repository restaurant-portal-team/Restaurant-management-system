/**
 * Maintenance Phase 5: offline tests of the restaurant_test migration guard (no database, fake URLs only).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKEND_ROOT } from './migration-env.ts';
import { deriveTestMigrationUrl, ROLLBACK_DATABASE } from './test-target.ts';

const SOURCE = 'postgresql://restaurant_migrator:fake-pass@localhost:5432/restaurant_dev';

describe('restaurant_test migration target guard (static)', () => {
  it('replaces only the database name', () => {
    const derived = new URL(deriveTestMigrationUrl(SOURCE));
    expect(derived.pathname).toBe('/restaurant_test');
    expect([derived.hostname, derived.port, derived.username]).toEqual(['localhost', '5432', 'restaurant_migrator']);
  });

  it('keeps harmless parameters (sslmode, connect_timeout, application_name)', () => {
    expect(new URL(deriveTestMigrationUrl(`${SOURCE}?sslmode=require&connect_timeout=5`)).pathname).toBe(
      '/restaurant_test',
    );
  });

  it('derives the rollback rehearsal database only from the approved allowlist', () => {
    expect(new URL(deriveTestMigrationUrl(SOURCE, ROLLBACK_DATABASE)).pathname).toBe('/restaurant_mp5_rollback');
    for (const target of ['restaurant_dev', 'restaurant-dev-shadow', 'postgres', 'restaurant_smtime_rehearsal']) {
      expect(() => deriveTestMigrationUrl(SOURCE, target as typeof ROLLBACK_DATABASE)).toThrow();
    }
  });

  it('keeps the Prisma schema selector only when it is public', () => {
    const derived = new URL(deriveTestMigrationUrl(`${SOURCE}?schema=public`));
    expect(derived.pathname).toBe('/restaurant_test');
    expect(derived.searchParams.get('schema')).toBe('public');
  });

  it.each([
    ['missing URL', undefined],
    ['not a URL', 'restaurant_dev'],
    ['wrong scheme', 'mysql://restaurant_migrator:x@localhost:5432/restaurant_dev'],
    ['runtime role', 'postgresql://restaurant_app:x@localhost:5432/restaurant_dev'],
    ['schema-check role', 'postgresql://restaurant_schema_checker:x@localhost:5432/restaurant_dev'],
    ['source is not restaurant_dev', 'postgresql://restaurant_migrator:x@localhost:5432/restaurant_test'],
    ['source is the shadow database', 'postgresql://restaurant_migrator:x@localhost:5432/restaurant-dev-shadow'],
    ['host override', `${SOURCE}?host=otherhost`],
    ['port override', `${SOURCE}?port=5433`],
    ['dbname override', `${SOURCE}?dbname=restaurant_dev`],
    ['user override', `${SOURCE}?user=postgres`],
    ['options override', `${SOURCE}?options=-c%20search_path%3Devil`],
    ['service file', `${SOURCE}?service=prod`],
    ['upper-case override', `${SOURCE}?HOST=otherhost`],
    ['schema other than public', `${SOURCE}?schema=other`],
    ['upper-case schema key', `${SOURCE}?SCHEMA=public`],
  ])('refuses: %s', (_name, url) => {
    expect(() => deriveTestMigrationUrl(url)).toThrow();
  });

  it('error messages never contain the URL or password', () => {
    try {
      deriveTestMigrationUrl('postgresql://restaurant_app:secret-pw@localhost:5432/restaurant_dev');
      throw new Error('expected a refusal');
    } catch (error: unknown) {
      expect(String(error)).not.toMatch(/secret-pw|localhost|postgresql:/);
    }
  });

  it('the Prisma config uses only the derived URL: no shadow database, no DATABASE_URL, no fallback', () => {
    const config = readFileSync(join(BACKEND_ROOT, 'prisma.test-migrate.config.ts'), 'utf8')
      .split('\n')
      .filter((line) => !/^\s*(\*|\/\*\*|\/\/)/.test(line))
      .join('\n');
    expect(config).toContain('const testUrl = deriveTestMigrationUrl(loadMigrationEnv().migrationUrl);');
    expect(config).toMatch(/datasource: \{\s*url: testUrl,\s*\}/);
    expect(config).not.toMatch(/shadowDatabaseUrl|DATABASE_URL|\?\?|\|\|/);
  });

  it('npm scripts run the live identity guard before every Prisma command on restaurant_test', () => {
    const scripts = (JSON.parse(readFileSync(join(BACKEND_ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> })
      .scripts;
    for (const name of ['db:migrate:status:test', 'db:migrate:deploy:test']) {
      expect(scripts[name], name).toMatch(/^npm run db:assert-test-target && prisma migrate \w+ --config prisma\.test-migrate\.config\.ts$/);
    }
    for (const name of ['db:migrate:status:rollback', 'db:migrate:deploy:rollback']) {
      expect(scripts[name], name).toMatch(/^npm run db:assert-rollback-target && prisma migrate \w+ --config prisma\.rollback-migrate\.config\.ts$/);
    }
    expect(scripts['db:assert-rollback-target']).toBe('node scripts/db/assert-test-target.ts --database=restaurant_mp5_rollback');
    // The rollback config derives only the rollback database through the same static guard.
    const config = readFileSync(join(BACKEND_ROOT, 'prisma.rollback-migrate.config.ts'), 'utf8');
    expect(config).toContain('deriveTestMigrationUrl(loadMigrationEnv().migrationUrl, ROLLBACK_DATABASE)');
    expect(config).not.toMatch(/shadowDatabaseUrl|DATABASE_URL|restaurant_dev/);
  });
});
