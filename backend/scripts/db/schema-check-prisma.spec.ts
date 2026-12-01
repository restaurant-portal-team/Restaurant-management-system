/**
 * OFFLINE tests for the schema-check Prisma runner and its config (no database connection, Prisma not run).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKEND_ROOT } from './migration-env.ts';
import {
  childEnvironment,
  parseCreatedObjects,
  prismaEntryPoint,
  summarizePrismaOutput,
} from './schema-check-prisma.ts';

describe('childEnvironment (allowlist)', () => {
  it('drops every database URL, PG* variable and unrelated secret', () => {
    const env = childEnvironment({
      Path: 'C:\\Windows',
      SystemRoot: 'C:\\Windows',
      TEMP: 'C:\\Temp',
      USERPROFILE: 'C:\\Users\\dev',
      DATABASE_URL: 'postgresql://restaurant_app:x@localhost/restaurant_dev',
      MIGRATION_DATABASE_URL: 'postgresql://restaurant_migrator:x@localhost/restaurant_dev',
      SHADOW_DATABASE_URL: 'postgresql://restaurant_migrator:x@localhost/restaurant-dev-shadow',
      SCHEMA_CHECK_DATABASE_URL: 'postgresql://restaurant_schema_checker:x@localhost/restaurant_schema_check',
      PGPASSWORD: 'x',
      PGOPTIONS: '-c role=postgres',
      AWS_SECRET_ACCESS_KEY: 'x',
      NODE_OPTIONS: '--require evil.js',
    });
    expect(Object.keys(env).sort()).toEqual(
      [
        'CHECKPOINT_DISABLE',
        'NODE_ENV',
        'NO_COLOR',
        'PRISMA_HIDE_UPDATE_MESSAGE',
        'Path',
        'SystemRoot',
        'TEMP',
        'USERPROFILE',
      ].sort(),
    );
    expect(JSON.stringify(env)).not.toMatch(/postgresql:|PG|AWS|NODE_OPTIONS/);
  });
});

describe('summarizePrismaOutput', () => {
  it('reports only Prisma error codes, never URLs, passwords or row data', () => {
    const output = [
      'Datasource "db": PostgreSQL database "restaurant_schema_check" at "127.0.0.1:5432"',
      'Error: P1000: Authentication failed for postgresql://restaurant_schema_checker:hunter2@127.0.0.1/x',
      'Error: P3018 ... DETAIL: Key (email)=(owner@example.com) $argon2id$v=19$abc token=deadbeef',
    ].join('\n');
    const summary = summarizePrismaOutput(output);
    expect(summary).toBe('Prisma error codes: P1000, P3018');
    expect(summary).not.toMatch(/hunter2|postgresql|example\.com|argon2|deadbeef|127\.0\.0\.1/);
    expect(summarizePrismaOutput('')).toBe('no Prisma error code reported');
  });
});

describe('prismaEntryPoint', () => {
  it('resolves the pinned local Prisma CLI inside backend/node_modules/prisma', () => {
    const entry = prismaEntryPoint().toLowerCase();
    expect(entry.endsWith(join('node_modules', 'prisma', 'build', 'index.js').toLowerCase())).toBe(true);
    expect(entry.startsWith(BACKEND_ROOT.toLowerCase())).toBe(true);
  });
});

describe('parseCreatedObjects', () => {
  it('extracts table and enum names from a --script diff', () => {
    const script = [
      'CREATE TYPE "staff_role" AS ENUM (\'OWNER\');',
      'CREATE TABLE "users" (',
      '  "id" UUID NOT NULL',
      ');',
      'CREATE TABLE "orders" (',
      ');',
    ].join('\n');
    expect(parseCreatedObjects(script)).toEqual({ tables: ['orders', 'users'], enums: ['staff_role'] });
  });
});

describe('prisma.schema-check.config.ts (static)', () => {
  const code = readFileSync(join(BACKEND_ROOT, 'prisma.schema-check.config.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');

  it('passes only the validated schema-check URL and no shadow database to Prisma', () => {
    const datasource = /datasource:\s*\{([\s\S]*?)\}/.exec(code)?.[1] ?? '';
    expect(datasource.replace(/\s+/g, '')).toBe('url:target.url,');
    expect(code).not.toMatch(/shadowDatabaseUrl/);
  });

  it('reads no other database variable, no runtime .env and no process.env', () => {
    expect(code).not.toMatch(/\b(?:DATABASE_URL|MIGRATION_DATABASE_URL|SHADOW_DATABASE_URL)\b/);
    expect(code).not.toMatch(/process\.env|loadEnvFile|dotenv|loadMigrationEnv/);
  });

  it('validates the target and the separation from project databases before exporting', () => {
    expect(code).toMatch(/const target = loadSchemaCheckTarget\(\);/);
    expect(code).toMatch(/assertDistinctFromProjectDatabases\(target\);/);
  });
});
