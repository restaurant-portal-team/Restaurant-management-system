import { defineConfig } from 'vitest/config';
import { PathOrderSequencer } from './test/support/db-suite-order.ts';

/**
 * Maintenance Phase 5 (B1, Option A): capacity scenarios (200 tables, 1000 ingredients, 50 categories) on the ISOLATED
 * database restaurant_test. Run ONLY after the normal isolated suite: npm run test:db:isolated:all. They leave the
 * limits filled (no DELETE for the runtime role), so restaurant_test needs the guarded, separately approved refresh
 * before the next isolated run. Never runs against restaurant_dev (connectIsolated refuses).
 */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/db-capacity/**/*.db-spec.ts'],
    fileParallelism: false,
    // Scenarios run in declaration order in one file; each refuses to start without the capacity it needs.
    sequence: { concurrent: false, sequencer: PathOrderSequencer },
    restoreMocks: true,
    testTimeout: 120_000,
    hookTimeout: 60_000,
    env: { NODE_ENV: 'test' },
  },
});
