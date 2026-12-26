/**
 * F21 (decision D2): fail-closed preconditions for the demo seed. Pure functions, unit tested.
 * The seed writes only when ALL of these hold:
 * - NODE_ENV is not "production";
 * - the target database is on the explicit allowlist of approved non-production databases;
 * - --confirm repeats the target database name exactly (explicit confirmation before writes);
 * - after connecting, current_database() equals the target and current_user is the runtime role;
 * - --owner-id names an ACTIVE OWNER account (the audit actor for every created record).
 */

/** Approved non-production databases. Anything else (including a typo or a production name) is refused. */
export const SEED_ALLOWED_DATABASES = [
  'restaurant_test',
  'restaurant_dev',
] as const;
export const SEED_RUNTIME_ROLE = 'restaurant_app';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class SeedRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SeedRefusal';
  }
}

export interface SeedArgs {
  database: (typeof SEED_ALLOWED_DATABASES)[number];
  ownerId: string;
}

export const SEED_USAGE =
  'Usage: npm run seed:demo -- --database=<restaurant_test|restaurant_dev> --owner-id=<active owner uuid> ' +
  '--confirm=<same database name>';

/** Parses --key=value arguments. Unknown, repeated or missing arguments are refused. */
export function parseSeedArgs(argv: readonly string[]): SeedArgs {
  const values = new Map<string, string>();
  for (const arg of argv) {
    const match = /^--(database|owner-id|confirm)=(.*)$/.exec(arg);
    if (match === null)
      throw new SeedRefusal(`Unknown argument. ${SEED_USAGE}`);
    const [, key = '', value = ''] = match;
    if (values.has(key))
      throw new SeedRefusal(`Argument --${key} was given more than once.`);
    values.set(key, value);
  }
  const database = values.get('database');
  const ownerId = values.get('owner-id');
  const confirm = values.get('confirm');
  if (
    database === undefined ||
    ownerId === undefined ||
    confirm === undefined
  ) {
    throw new SeedRefusal(`Missing argument. ${SEED_USAGE}`);
  }
  if (!isAllowedDatabase(database)) {
    throw new SeedRefusal(
      'The target database is not on the demo-seed allowlist. Nothing was written.',
    );
  }
  if (confirm !== database) {
    throw new SeedRefusal(
      '--confirm must repeat the target database name exactly. Nothing was written.',
    );
  }
  if (!UUID_PATTERN.test(ownerId))
    throw new SeedRefusal('--owner-id must be a UUID.');
  return { database, ownerId: ownerId.toLowerCase() };
}

export function isAllowedDatabase(name: string): name is SeedArgs['database'] {
  return (SEED_ALLOWED_DATABASES as readonly string[]).includes(name);
}

export function assertSeedEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): void {
  if (env.NODE_ENV === 'production') {
    throw new SeedRefusal(
      'The demo seed never runs with NODE_ENV=production. Nothing was written.',
    );
  }
}

/** Returns DATABASE_URL with its database path replaced by the target (host, port and role unchanged). */
export function targetDatabaseUrl(
  baseUrl: string,
  database: SeedArgs['database'],
): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new SeedRefusal('DATABASE_URL in backend/.env is not a valid URL.');
  }
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    throw new SeedRefusal(
      'DATABASE_URL in backend/.env is not a PostgreSQL URL.',
    );
  }
  url.pathname = `/${database}`;
  return url.toString();
}

export interface ConnectedIdentity {
  database: string;
  role: string;
}

export function assertConnectedIdentity(
  args: SeedArgs,
  identity: ConnectedIdentity,
): void {
  if (
    identity.database !== args.database ||
    identity.role !== SEED_RUNTIME_ROLE
  ) {
    throw new SeedRefusal(
      'Connected database or role does not match the confirmed target. Nothing was written.',
    );
  }
}

export interface OwnerRow {
  id: string;
  fullName: string;
  email: string;
  role: string;
  isActive: boolean;
}

export function assertSeedOwner(
  owner: OwnerRow | null,
): asserts owner is OwnerRow {
  if (owner?.role !== 'OWNER' || !owner.isActive) {
    throw new SeedRefusal(
      '--owner-id must belong to an active OWNER account. Nothing was written.',
    );
  }
}
