/**
 * Maintenance Phase 5 (Gate 2 remediation, human-approved 2026-12-25): static guard for migrating the ISOLATED test
 * database restaurant_test with the migration role.
 *
 * The URL is derived from MIGRATION_DATABASE_URL (backend/.env.migrate, restaurant_migrator @ restaurant_dev) by
 * replacing ONLY the database name. It fails closed - and never falls back to restaurant_dev - when:
 *   - the source URL is missing, unparsable or not postgresql://;
 *   - the source role is not restaurant_migrator or the source database is not restaurant_dev;
 *   - any query parameter could redirect the connection (host, port, dbname, user, service, options, ...);
 *   - the derived destination is not restaurant_test on the same host and port, or equals the source.
 * Values are never printed; error messages name variables only.
 */
import { isSameDestination, parsePgDestination, UnsafeDatabaseConfigError } from './destination.ts';

export const TEST_DATABASE = 'restaurant_test';
export const DEV_DATABASE = 'restaurant_dev';
export const MIGRATION_ROLE_NAME = 'restaurant_migrator';
/** MP5 rollback rehearsal: disposable database restored from the pre-MP5 restaurant_test backup (human-created). */
export const ROLLBACK_DATABASE = 'restaurant_mp5_rollback';
/** The only databases a derived migration URL may ever point at; restaurant_dev and its shadow are never included. */
export const ISOLATED_TARGETS = [TEST_DATABASE, ROLLBACK_DATABASE] as const;
export type IsolatedTarget = (typeof ISOLATED_TARGETS)[number];

/** Only these query parameters may appear (none of them can change host, port, database or role). */
const ALLOWED_PARAMETERS = new Set(['sslmode', 'connect_timeout', 'application_name']);

export function deriveTestMigrationUrl(migrationUrl: string | undefined, database: IsolatedTarget = TEST_DATABASE): string {
  if (!(ISOLATED_TARGETS as readonly string[]).includes(database)) {
    throw new UnsafeDatabaseConfigError('Refusing: the target is not an approved isolated database.');
  }
  if (migrationUrl === undefined) {
    throw new UnsafeDatabaseConfigError('MIGRATION_DATABASE_URL is required (backend/.env.migrate).');
  }
  const source = parsePgDestination(migrationUrl, 'MIGRATION_DATABASE_URL');
  const url = new URL(migrationUrl);
  for (const [key, value] of url.searchParams) {
    // Prisma's schema selector is accepted only for the application schema (Gate 3: the source URL carries it).
    if (key === 'schema' && value === 'public') continue;
    if (!ALLOWED_PARAMETERS.has(key.toLowerCase())) {
      throw new UnsafeDatabaseConfigError(`MIGRATION_DATABASE_URL has a disallowed query parameter: ${key}.`);
    }
  }
  if (decodeURIComponent(url.username) !== MIGRATION_ROLE_NAME) {
    throw new UnsafeDatabaseConfigError(`MIGRATION_DATABASE_URL must use the role ${MIGRATION_ROLE_NAME}.`);
  }
  if (source.database !== DEV_DATABASE) {
    throw new UnsafeDatabaseConfigError(`MIGRATION_DATABASE_URL must target ${DEV_DATABASE} (the derived URL replaces it).`);
  }
  url.pathname = `/${database}`;
  const derived = url.toString();
  const target = parsePgDestination(derived, `derived ${database} URL`);
  if (
    target.database !== database ||
    target.host !== source.host ||
    target.port !== source.port ||
    isSameDestination(source, target)
  ) {
    throw new UnsafeDatabaseConfigError(`Refusing: the derived URL does not resolve to ${database} only.`);
  }
  return derived;
}
