import type { ClientBase, PoolConfig } from 'pg';

/**
 * SM-TIME-01: every PostgreSQL session of the application runs with TimeZone=UTC.
 *
 * Why: @prisma/adapter-pg writes JavaScript dates as UTC wall-clock text without an offset and, when reading a
 * timestamptz, replaces the returned offset with +00:00. Both are correct only in a UTC session. In any other session
 * time zone, stored instants are shifted by the zone offset (Phase A, 2026-12-25).
 *
 * How: the setting is sent as a connection startup option, so it applies to every physical connection (each pooled
 * connection, every reconnect and every restart). Startup options take precedence over the server default and over
 * per-role or per-database settings, so neither the Windows/Node.js time zone nor the server configuration matters.
 * BUSINESS_TIMEZONE (business reporting) is unrelated and unchanged.
 */
export const UTC_SESSION_OPTIONS = '-c TimeZone=UTC';

/** Safe messages: never include the connection string, host, user or password. */
export const UTC_SESSION_ERROR = 'The database session time zone is not UTC; the connection was refused (SM-TIME-01).';
export const CONNECTION_OPTIONS_ERROR =
  'The database connection string must not set "options": the application fixes the session time zone to UTC.';
export const CONNECTION_URL_ERROR = 'The database connection string is not a valid URL.';

const TIME_ZONE_QUERY = "SELECT current_setting('TimeZone') AS tz";

/**
 * Connection settings with the UTC startup option. A connection string that carries its own "options" parameter is
 * refused, because node-postgres would let it override the option set here.
 */
export function utcSessionConfig(connectionString: string): { connectionString: string; options: string } {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error(CONNECTION_URL_ERROR);
  }
  if (url.searchParams.has('options')) throw new Error(CONNECTION_OPTIONS_ERROR);
  return { connectionString, options: UTC_SESSION_OPTIONS };
}

/** Throws UTC_SESSION_ERROR unless the session reports exactly UTC. */
export async function assertUtcSession(client: Pick<ClientBase, 'query'>): Promise<void> {
  const result = await client.query<{ tz: string }>(TIME_ZONE_QUERY);
  if (result.rows[0]?.tz !== 'UTC') throw new Error(UTC_SESSION_ERROR);
}

/**
 * Pool settings for PrismaPg / pg.Pool: UTC startup option plus a fail-closed check on every new physical connection
 * (pg-pool onConnect: a failing hook closes that connection and fails the request that wanted it).
 */
export function utcPoolConfig(
  connectionString: string,
  pool: Omit<PoolConfig, 'connectionString' | 'options' | 'onConnect'> = {},
): PoolConfig {
  // pg-pool 3.14 awaits a promise returned by onConnect (and closes the connection when it rejects); the bundled
  // @types/pg still declares a void return.
  const onConnect = assertUtcSession as unknown as PoolConfig['onConnect'];
  return { ...pool, ...utcSessionConfig(connectionString), onConnect };
}

/** True when an error (or one of its causes) is the UTC refusal, however a driver adapter wrapped it. */
export function isUtcSessionError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    if (current instanceof Error && current.message.includes(UTC_SESSION_ERROR)) return true;
    if (typeof current === 'object' && 'message' in current && String(current.message).includes(UTC_SESSION_ERROR)) {
      return true;
    }
    current = typeof current === 'object' && 'cause' in current ? current.cause : undefined;
  }
  return false;
}
