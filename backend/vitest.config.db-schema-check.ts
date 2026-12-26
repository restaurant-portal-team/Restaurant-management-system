import { defineConfig } from 'vitest/config';

/**
 * Fresh-schema verification on the DISPOSABLE database restaurant_schema_check (F02 Gate C maintenance,
 * human-approved 2026-12-01). Run explicitly with `npm run test:db:schema-check`; never part of `npm test`,
 * `npm run test:db` or `npm run test:db:isolated`.
 * Requires the human-created role/database and backend/.env.schema-check. Resets ONLY schema public of
 * restaurant_schema_check, after the live guard (scripts/db/schema-check-guard.ts) passes.
 */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/db-schema-check/**/*.db-spec.ts'],
    fileParallelism: false,
    sequence: { concurrent: false },
    restoreMocks: true,
    testTimeout: 180_000,
    hookTimeout: 300_000,
    env: { NODE_ENV: 'test' },
  },
});
