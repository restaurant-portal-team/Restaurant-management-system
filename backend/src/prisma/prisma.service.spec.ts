import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../config/env.validation.js';
import { PrismaService, runtimePoolConfig } from './prisma.service.js';
import { assertUtcSession, CONNECTION_OPTIONS_ERROR, UTC_SESSION_ERROR } from './utc-session.js';

const URL = 'postgresql://restaurant_app:s3cret-pw@127.0.0.1:5432/restaurant_dev';
const config = (url = URL) => ({ get: () => url }) as unknown as ConfigService<AppConfig, true>;

function service(queryRaw: () => Promise<unknown>) {
  const instance = new PrismaService(config());
  Object.defineProperty(instance, '$queryRaw', { value: vi.fn(queryRaw) });
  return instance;
}

describe('PrismaService UTC safeguards (SM-TIME-01)', () => {
  it('runtime pool: UTC startup option, on-connect check and the existing pool settings', () => {
    expect(runtimePoolConfig(URL)).toEqual({
      connectionString: URL,
      options: '-c TimeZone=UTC',
      onConnect: assertUtcSession,
      application_name: 'restaurant-portal-api',
      max: 10,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
    });
  });

  it('refuses at construction a DATABASE_URL that sets its own options, without echoing it', () => {
    expect(() => new PrismaService(config(`${URL}?options=-c%20TimeZone%3DAsia%2FKarachi`))).toThrow(
      CONNECTION_OPTIONS_ERROR,
    );
  });

  it('startup passes only when the session reports UTC', async () => {
    await expect(service(() => Promise.resolve([{ tz: 'UTC' }])).onModuleInit()).resolves.toBeUndefined();
    for (const rows of [[{ tz: 'Asia/Karachi' }], [{ tz: 'Etc/UTC' }], []]) {
      await expect(service(() => Promise.resolve(rows)).onModuleInit()).rejects.toThrow(UTC_SESSION_ERROR);
    }
  });

  it('startup stops when the connection itself was refused for its time zone (wrapped error)', async () => {
    const wrapped = new Error('DriverAdapterError', { cause: new Error(UTC_SESSION_ERROR) });
    await expect(service(() => Promise.reject(wrapped)).onModuleInit()).rejects.toThrow(UTC_SESSION_ERROR);
  });

  it('an unreachable database keeps the lazy start and logs only a safe code', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const down = Object.assign(new Error(`connect ECONNREFUSED ${URL}`), { code: 'ECONNREFUSED' });
    await expect(service(() => Promise.reject(down)).onModuleInit()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      'Database not reachable at startup (ECONNREFUSED); session time zone checked on connect',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/s3cret|127\.0\.0\.1/);
  });
});
