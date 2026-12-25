import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, beforeAll } from 'vitest';

// Maintenance Phase 6 (D1): pages are lazy route chunks. Transforming a whole portal on first use can exceed Testing
// Library's default wait, so the modules are loaded once per test file here; lazy pages still render asynchronously.
// Lazy pages add one asynchronous step; under a parallel full run the 1 s default wait was occasionally too short.
// Only the waiting time changes (findBy/waitFor), never an assertion.
configure({ asyncUtilTimeout: 3_000 });

beforeAll(async () => {
  await Promise.all([
    import('../app/portals/owner'),
    import('../app/portals/kitchen'),
    import('../app/portals/waiter'),
    import('../app/portals/customer'),
    import('../layouts/staff-shell'),
    import('../layouts/guest-shell'),
  ]);
}, 30_000);

afterEach(() => {
  cleanup();
});
