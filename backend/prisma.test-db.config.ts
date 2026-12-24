/**
 * RESTAURANT_TEST-ONLY Prisma CLI configuration (F08 Gate 2, human-approved 2026-12-16).
 *
 * Purpose: apply committed migrations to the isolated test database restaurant_test, which the F05-F08
 * `npm run test:db:isolated` suites use. Intended commands ONLY, run from backend/ with the approved locally
 * installed patched Prisma CLI (never `npx`, which could fetch an unverified package):
 *   node node_modules/prisma/build/index.js migrate status --config prisma.test-db.config.ts
 *   node node_modules/prisma/build/index.js migrate deploy --config prisma.test-db.config.ts
 *
 * Required sequence before either command (SM-01 workflow; root README section 3 and
 * tools/prisma-lock/README.md):
 *   1. node tools/prisma-lock/verify-lock.mjs                  (must print PRISMA-LOCK-VERIFY-PASS)
 *   2. set PRISMA_SCHEMA_ENGINE_BINARY to the approved platform-specific verified schema engine
 *      (a user-specific path outside the repository; never committed)
 *   3. node tools/prisma-lock/engine-verify.mjs                (must print ENGINE-VERIFY-PASS)
 *   4. node tools/prisma-lock/verify-install.mjs               (must print PRISMA-INSTALL-VERIFY-PASS)
 *   5. `migrate status` (read-only) and `migrate deploy` ONLY after separate human approval and a passing database
 *      isolation check (npm run db:assert-isolation); any failure above stops the procedure.
 *
 * Guarantees (fail closed; error messages never include URLs, user names or passwords):
 * - The URL is MIGRATION_DATABASE_URL (restaurant_migrator, backend/.env.migrate) with ONLY the database name
 *   replaced by "restaurant_test". DATABASE_URL and backend/.env are never read.
 * - Refuses unless the resulting database name is exactly "restaurant_test" and it differs from the migration
 *   (restaurant_dev) and shadow databases (static LEVEL 1 comparison of host, port and name).
 * - No shadowDatabaseUrl is configured: `migrate deploy` / `migrate status` never need one, and commands that would
 *   (migrate dev / diff --from-migrations) fail instead of wiping anything.
 * - Never use this config with `migrate reset`, `db push` or `migrate dev`; restaurant_test is kept (human decision).
 */
import { defineConfig } from 'prisma/config';
import { isSameDestination, parsePgDestination } from './scripts/db/destination.ts';
import { loadMigrationEnv } from './scripts/db/migration-env.ts';

const TEST_DATABASE = 'restaurant_test';

const { migrationUrl, shadowUrl } = loadMigrationEnv();
if (migrationUrl === undefined) {
  throw new Error('MIGRATION_DATABASE_URL is required (backend/.env.migrate).');
}

let testUrl: string;
try {
  const url = new URL(migrationUrl);
  if (url.searchParams.has('dbname') || url.searchParams.has('database')) {
    throw new Error('database override parameter');
  }
  url.pathname = `/${TEST_DATABASE}`;
  testUrl = url.toString();
} catch {
  throw new Error('MIGRATION_DATABASE_URL is not a usable PostgreSQL URL for restaurant_test.');
}

const target = parsePgDestination(testUrl, 'restaurant_test URL');
if (target.database !== TEST_DATABASE) {
  throw new Error('Refusing to run: the target database is not restaurant_test.');
}
if (isSameDestination(target, parsePgDestination(migrationUrl, 'MIGRATION_DATABASE_URL'))) {
  throw new Error('Refusing to run: restaurant_test resolves to the migration database.');
}
if (shadowUrl !== undefined && isSameDestination(target, parsePgDestination(shadowUrl, 'SHADOW_DATABASE_URL'))) {
  throw new Error('Refusing to run: restaurant_test resolves to the shadow database.');
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: testUrl,
  },
});
