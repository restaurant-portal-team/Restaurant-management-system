/**
 * npm run db:assert-test-target
 *
 * Maintenance Phase 5: LEVEL 2 live guard before any migrator operation on restaurant_test (migrate deploy/status,
 * backup). Read-only: identity SELECTs only. Refuses (exit 1) unless ALL hold:
 *   - the derived URL passes the static guard (scripts/db/test-target.ts);
 *   - on that connection current_database() = restaurant_test, current_user = session_user = restaurant_migrator,
 *     and restaurant_migrator owns the database;
 *   - restaurant_dev (same credentials, original URL) is a DIFFERENT database in the SAME cluster.
 * Output: database and role names and status words only - never URLs or passwords.
 */
import { UnsafeDatabaseConfigError } from './destination.ts';
import { fetchIdentity, isSameCluster, isSameDatabase, withClient } from './identity.ts';
import { loadMigrationEnv } from './migration-env.ts';
import { describeCode, safeErrorCode } from './safe-error.ts';
import { DEV_DATABASE, deriveTestMigrationUrl, MIGRATION_ROLE_NAME, TEST_DATABASE } from './test-target.ts';

function fail(message: string): never {
  console.error(`[db:assert-test-target] FAIL: ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const { migrationUrl } = loadMigrationEnv();
  let testUrl: string;
  try {
    testUrl = deriveTestMigrationUrl(migrationUrl);
  } catch (error: unknown) {
    fail(error instanceof UnsafeDatabaseConfigError ? error.message : 'invalid migration configuration');
  }
  if (migrationUrl === undefined) fail('MIGRATION_DATABASE_URL is required.');

  const facts = await withClient(testUrl, async (client) => {
    const result = await client.query<{ db: string; role: string; session: string; owner: string }>(
      `SELECT current_database()::text AS db, current_user::text AS role, session_user::text AS session,
              (SELECT pg_get_userbyid(datdba)::text FROM pg_database WHERE datname = current_database()) AS owner`,
    );
    return result.rows[0];
  });
  if (!facts) fail('identity query returned no row');
  if (facts.db !== TEST_DATABASE) fail(`connected database is ${facts.db}, expected ${TEST_DATABASE}`);
  if (facts.role !== MIGRATION_ROLE_NAME || facts.session !== MIGRATION_ROLE_NAME) {
    fail(`connected role is ${facts.role}/${facts.session}, expected ${MIGRATION_ROLE_NAME}`);
  }
  if (facts.owner !== MIGRATION_ROLE_NAME) fail(`${TEST_DATABASE} is owned by ${facts.owner}`);

  const [test, dev] = await Promise.all([fetchIdentity(testUrl), fetchIdentity(migrationUrl)]);
  if (dev.database !== DEV_DATABASE) fail(`reference database is ${dev.database}, expected ${DEV_DATABASE}`);
  if (!isSameCluster(test, dev)) fail('restaurant_test is not in the same cluster as restaurant_dev');
  if (isSameDatabase(test, dev)) fail('restaurant_test resolves to restaurant_dev');
  console.log(`[db:assert-test-target] PASS: ${TEST_DATABASE} as ${MIGRATION_ROLE_NAME}; distinct from ${DEV_DATABASE}, same cluster.`);
}

try {
  await main();
} catch (error: unknown) {
  const code = safeErrorCode(error);
  console.error(`[db:assert-test-target] FAIL: unexpected error [${code}] (${describeCode(code)})`);
  process.exit(1);
}
