import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import type { PoolConfig } from 'pg';
import type { AppConfig } from '../config/env.validation.js';
import { PrismaClient } from '../generated/prisma/client.js';
import { isUtcSessionError, UTC_SESSION_ERROR, utcPoolConfig } from './utc-session.js';

/** Runtime pool settings: UTC session on every connection, checked on connect (SM-TIME-01). */
export function runtimePoolConfig(databaseUrl: string): PoolConfig {
  return utcPoolConfig(databaseUrl, {
    application_name: 'restaurant-portal-api',
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });
}

/**
 * Runtime Prisma client.
 * Uses ONLY DATABASE_URL (restaurant_app: DML-only role). Migration credentials are never
 * available to this process (see env.validation.ts and prisma.config.ts).
 * Connections are opened lazily, so the API can start and report "database: down"
 * instead of crashing when PostgreSQL is unavailable.
 * SM-TIME-01: every session uses TimeZone=UTC; a reachable database with any other session time zone stops the
 * startup, and every new pooled connection is checked again.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor(config: ConfigService<AppConfig, true>) {
    super({ adapter: new PrismaPg(runtimePoolConfig(config.get('DATABASE_URL', { infer: true }))) });
  }

  /** Runs before the HTTP server starts listening. */
  async onModuleInit(): Promise<void> {
    let rows: { tz: string }[];
    try {
      rows = await this.$queryRaw<{ tz: string }[]>`SELECT current_setting('TimeZone') AS tz`;
    } catch (error: unknown) {
      // The driver error is deliberately not attached: it may carry connection details.
      // eslint-disable-next-line preserve-caught-error
      if (isUtcSessionError(error)) throw new Error(UTC_SESSION_ERROR);
      // Unavailable database: keep the lazy behaviour; every later connection is still checked on connect.
      this.logger.warn(`Database not reachable at startup (${classify(error)}); session time zone checked on connect`);
      return;
    }
    if (rows[0]?.tz !== 'UTC') throw new Error(UTC_SESSION_ERROR);
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}

function classify(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const { code } = error;
    if (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
  }
  return error instanceof Error ? error.name : 'unknown';
}
