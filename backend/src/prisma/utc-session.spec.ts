import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClientBase } from 'pg';
import {
  assertUtcSession,
  CONNECTION_OPTIONS_ERROR,
  CONNECTION_URL_ERROR,
  isUtcSessionError,
  UTC_SESSION_ERROR,
  UTC_SESSION_OPTIONS,
  utcPoolConfig,
  utcSessionConfig,
} from './utc-session.js';

const URL_WITH_SECRET = 'postgresql://restaurant_app:s3cret-pw@db.internal:5432/restaurant_dev?sslmode=require';
const client = (tz: string | undefined) =>
  ({ query: vi.fn(() => Promise.resolve({ rows: tz === undefined ? [] : [{ tz }] })) }) as unknown as Pick<
    ClientBase,
    'query'
  > & { query: ReturnType<typeof vi.fn> };

describe('UTC session configuration (SM-TIME-01)', () => {
  it('adds the UTC startup option and keeps the connection string (credentials, TLS) untouched', () => {
    expect(UTC_SESSION_OPTIONS).toBe('-c TimeZone=UTC');
    expect(utcSessionConfig(URL_WITH_SECRET)).toEqual({ connectionString: URL_WITH_SECRET, options: '-c TimeZone=UTC' });
  });

  it('pool settings keep the caller settings and add the option and an on-connect check', () => {
    const config = utcPoolConfig(URL_WITH_SECRET, { application_name: 'x', max: 3, connectionTimeoutMillis: 5_000 });
    expect(config).toMatchObject({
      connectionString: URL_WITH_SECRET,
      options: UTC_SESSION_OPTIONS,
      application_name: 'x',
      max: 3,
      connectionTimeoutMillis: 5_000,
      onConnect: assertUtcSession,
    });
  });

  it('refuses a connection string with its own options (it would override UTC) without echoing it', () => {
    for (const url of [
      `${URL_WITH_SECRET}&options=-c%20TimeZone%3DAsia%2FKarachi`,
      'postgresql://u:s3cret-pw@h/db?options=-c%20search_path%3Dx',
    ]) {
      expect(() => utcSessionConfig(url)).toThrow(CONNECTION_OPTIONS_ERROR);
      try {
        utcSessionConfig(url);
      } catch (error) {
        expect(String(error)).not.toMatch(/s3cret|db\.internal|Karachi/);
      }
    }
    expect(() => utcSessionConfig('not a url s3cret')).toThrow(CONNECTION_URL_ERROR);
    expect(() => utcPoolConfig('not a url')).toThrow(CONNECTION_URL_ERROR);
  });

  it('accepts only a session that reports exactly UTC', async () => {
    await expect(assertUtcSession(client('UTC'))).resolves.toBeUndefined();
    for (const tz of ['Asia/Karachi', 'Etc/UTC', 'GMT', 'utc', '', undefined]) {
      await expect(assertUtcSession(client(tz))).rejects.toThrow(UTC_SESSION_ERROR);
    }
    const c = client('UTC');
    await assertUtcSession(c);
    expect(c.query).toHaveBeenCalledWith("SELECT current_setting('TimeZone') AS tz");
  });

  it('recognises the refusal also when wrapped by a driver adapter', () => {
    const inner = new Error(UTC_SESSION_ERROR);
    expect(isUtcSessionError(inner)).toBe(true);
    expect(isUtcSessionError(new Error('wrapped', { cause: inner }))).toBe(true);
    expect(isUtcSessionError({ message: `DriverAdapterError: ${UTC_SESSION_ERROR}` })).toBe(true);
    expect(isUtcSessionError(new Error('connect ECONNREFUSED'))).toBe(false);
    expect(isUtcSessionError(null)).toBe(false);
  });
});

describe('session time zone mutation protection (SM-TIME-01, offline static scan)', () => {
  const MUTATION = /SET\s+(LOCAL\s+|SESSION\s+)?(TIME\s+ZONE|TimeZone)|set_config\s*\(\s*'TimeZone'/i;

  it('detects every form of a session time zone change', () => {
    for (const sql of ["SET TimeZone = 'x'", "SET LOCAL TIME ZONE 'x'", "set session timezone to 'x'", "set_config('TimeZone', 'x', false)"]) {
      expect(MUTATION.test(sql)).toBe(true);
    }
    expect(MUTATION.test("SET LOCAL lock_timeout = '3s'")).toBe(false);
  });

  it('no application source changes the session time zone after connecting', () => {
    const offenders: string[] = [];
    let scanned = 0;
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== 'generated') walk(path);
        } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) {
          scanned += 1;
          if (MUTATION.test(readFileSync(path, 'utf8'))) offenders.push(path);
        }
      }
    };
    walk(fileURLToPath(new URL('..', import.meta.url))); // backend/src
    expect(scanned).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  });
});
