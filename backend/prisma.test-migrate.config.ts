/**
 * restaurant_test-ONLY Prisma CLI configuration (Maintenance Phase 5, Gate 2 remediation, human-approved 2026-12-25).
 *
 * Used exclusively by:  npm run db:migrate:deploy:test  and  npm run db:migrate:status:test
 *   = db:assert-test-target (LEVEL 2 live identity guard, read-only)
 *     + prisma migrate deploy|status --config prisma.test-migrate.config.ts
 *
 * Guarantees:
 * - The datasource URL is derived from MIGRATION_DATABASE_URL by replacing only the database name with
 *   restaurant_test (scripts/db/test-target.ts); any role, database or query-parameter anomaly throws here, before
 *   Prisma connects. There is no fallback: on failure no URL is given to Prisma at all.
 * - No shadowDatabaseUrl: migrate deploy/status need none, so the development shadow database is never touched.
 * - schema.prisma declares no url/env() and this file never reads DATABASE_URL.
 */
import { defineConfig } from 'prisma/config';
import { loadMigrationEnv } from './scripts/db/migration-env.ts';
import { deriveTestMigrationUrl } from './scripts/db/test-target.ts';

const testUrl = deriveTestMigrationUrl(loadMigrationEnv().migrationUrl);

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: testUrl,
  },
});
