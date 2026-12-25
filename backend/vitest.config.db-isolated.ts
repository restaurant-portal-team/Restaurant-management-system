import { defineConfig } from 'vitest/config';
import { PathOrderSequencer } from './test/support/db-suite-order.ts';

/**
 * F05 concurrency suite on the ISOLATED test database restaurant_test. Run explicitly with
 * `npm run test:db:isolated`. Never runs against restaurant_dev (the helper refuses).
 * Requires backend/.env (restaurant_app credentials) and the human-created restaurant_test database.
 */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/db-isolated/**/*.db-spec.ts'],
    fileParallelism: false,
    // Maintenance Phase 5 (B1): explicit file order and a read-only capacity preflight; the capacity scenarios run
    // separately afterwards (npm run test:db:isolated:all = test:db:isolated && test:db:capacity).
    sequence: { concurrent: false, sequencer: PathOrderSequencer },
    globalSetup: ['./test/db-isolated/headroom.global.ts'],
    restoreMocks: true,
    testTimeout: 120_000,
    hookTimeout: 60_000,
    env: { NODE_ENV: 'test' },
  },
});
