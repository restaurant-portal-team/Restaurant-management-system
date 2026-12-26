/**
 * DISPOSABLE SCHEMA-CHECK Prisma CLI configuration (F02 Gate C maintenance, human-approved 2026-12-01, R4).
 *
 * Used exclusively by the fresh-schema suite (npm run test:db:schema-check), which launches the local Prisma CLI
 * with an allowlisted environment and `--config prisma.schema-check.config.ts`.
 *
 * Guarantees:
 * - The ONLY datasource URL is SCHEMA_CHECK_DATABASE_URL from backend/.env.schema-check (no process.env
 *   fallback, no DATABASE_URL / MIGRATION_DATABASE_URL / SHADOW_DATABASE_URL, no shadow database).
 * - The URL is strictly validated (database restaurant_schema_check, user restaurant_schema_checker,
 *   only ?schema=public) and must differ from every existing project database URL. Any failure throws, so
 *   Prisma never starts.
 * - The live server-side guard (scripts/db/schema-check-guard.ts) runs in the test before and after Prisma.
 */
import { defineConfig } from 'prisma/config';
import { assertDistinctFromProjectDatabases, loadSchemaCheckTarget } from './scripts/db/schema-check-env.ts';

const target = loadSchemaCheckTarget();

assertDistinctFromProjectDatabases(target);

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: target.url,
  },
});
