import { Logger } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service.js';
import { UTC_SESSION_ERROR } from '../prisma/utc-session.js';
import { HealthService } from './health.service.js';

function createService(queryRaw: () => Promise<unknown>): HealthService {
  const prisma = { $queryRaw: vi.fn(queryRaw) } as unknown as PrismaService;
  return new HealthService(prisma);
}

describe('HealthService', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  it('reports ok when the database answers with a UTC session', async () => {
    const report = await createService(() => Promise.resolve([{ tz: 'UTC' }])).check();
    expect(report.status).toBe('ok');
    expect(report.database).toBe('up');
    expect(Number.isNaN(Date.parse(report.timestamp))).toBe(false);
  });

  it('reports database down without leaking driver details', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const error = Object.assign(
      new Error('connect ECONNREFUSED postgresql://restaurant_app:secret@127.0.0.1'),
      { code: 'ECONNREFUSED' },
    );

    const report = await createService(() => Promise.reject(error)).check();

    expect(report).toMatchObject({ status: 'error', database: 'down' });
    expect(warn).toHaveBeenCalledWith('Database health check failed (ECONNREFUSED)');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });

  it('reports database down when the session time zone is not UTC (SM-TIME-01), with a safe log', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    for (const rows of [[{ tz: 'Asia/Karachi' }], [{ tz: 'Etc/UTC' }], [], [{ '?column?': 1 }]]) {
      const report = await createService(() => Promise.resolve(rows)).check();
      expect(report).toMatchObject({ status: 'error', database: 'down' });
      expect(Object.keys(report).sort()).toEqual(['database', 'status', 'timestamp']);
    }
    expect(error).toHaveBeenCalledWith('Database health check failed (SESSION_TIMEZONE_NOT_UTC)');
    expect(JSON.stringify(error.mock.calls)).not.toContain('Karachi');
  });

  it('reports database down when a new connection was refused for its time zone', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const refused = new Error('DriverAdapterError', { cause: new Error(UTC_SESSION_ERROR) });
    const report = await createService(() => Promise.reject(refused)).check();
    expect(report).toMatchObject({ status: 'error', database: 'down' });
    expect(error).toHaveBeenCalledWith('Database health check failed (SESSION_TIMEZONE_NOT_UTC)');
  });

  it('times out a hanging database check', async () => {
    vi.useFakeTimers();
    try {
      const pending = createService(() => new Promise(() => undefined)).check();
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(pending).resolves.toMatchObject({ status: 'error', database: 'down' });
    } finally {
      vi.useRealTimers();
    }
  });
});
