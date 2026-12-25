/**
 * Maintenance Phase 5 rollback rehearsal: Prisma CLI config for the disposable database restaurant_mp5_rollback ONLY
 * (restored from the pre-MP5 restaurant_test backup). Same static guard as prisma.test-migrate.config.ts; no shadow
 * database, no fallback. Used only through npm run db:migrate:{status,deploy}:rollback (live guard first).
 */
import { defineConfig } from 'prisma/config';
import { loadMigrationEnv } from './scripts/db/migration-env.ts';
import { deriveTestMigrationUrl, ROLLBACK_DATABASE } from './scripts/db/test-target.ts';

const rollbackUrl = deriveTestMigrationUrl(loadMigrationEnv().migrationUrl, ROLLBACK_DATABASE);

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: rollbackUrl,
  },
});
