/**
 * OFFLINE tests for the schema-check Prisma runner and its config (no database connection, Prisma not run).
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_ROOT } from './migration-env.ts';
import {
  approvedPrismaCliFrom,
  childEnvironment,
  loadApprovedPrismaCli,
  parseCreatedObjects,
  prismaEntryPoint,
  summarizePrismaOutput,
  verifySchemaEngine,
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

// ---------------------------------------------------------------------------------------------------------
// SM-01 patched Prisma compatibility: approved identity, containment, verified engine, offline environment.
// Fixtures live in the OS temp directory (never inside the repository) and are removed after each test.
// ---------------------------------------------------------------------------------------------------------

const APPROVED_NAME = '@zainab-mujahid/prisma';
const APPROVED_VERSION = '7.10.1-security.1';
const MANIFEST = join(BACKEND_ROOT, 'tools', 'prisma-lock', 'approved-prisma.json');
const CLI_PLACEMENT = ['lockfile', 'privatePlacements', 'node_modules/prisma'] as const;
const BASE_CHILD_KEYS = ['CHECKPOINT_DISABLE', 'NODE_ENV', 'NO_COLOR', 'PRISMA_HIDE_UPDATE_MESSAGE'];

const approvedManifest = (): Record<string, unknown> =>
  JSON.parse(readFileSync(MANIFEST, 'utf8')) as Record<string, unknown>;

/** Approved manifest with one nested value replaced (undefined deletes it). */
function changed(path: readonly string[], value: unknown): Record<string, unknown> {
  const root = approvedManifest();
  let node = root;
  for (const key of path.slice(0, -1)) node = node[key] as Record<string, unknown>;
  const last = path[path.length - 1] ?? '';
  if (value === undefined) Reflect.deleteProperty(node, last);
  else node[last] = value;
  return root;
}

const tempRoots: string[] = [];
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rms-prisma-cli-')));
  tempRoots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Writes a fake CLI package (package.json + build/index.js); undefined fields are omitted. */
function writeCli(packageDir: string, identity: { name?: string; version?: string }): void {
  mkdirSync(join(packageDir, 'build'), { recursive: true });
  writeFileSync(join(packageDir, 'build', 'index.js'), '// fixture, never executed\n');
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify(identity));
}

function fixtureRoot(identity: { name?: string; version?: string }): string {
  const root = tempDir();
  writeCli(join(root, 'node_modules', 'prisma'), identity);
  return root;
}

/** Header that passes the format/architecture checks of the host pin but can never match its SHA-256. */
function fakeEngineBytes(): Buffer {
  const buf = Buffer.alloc(0x200);
  if (process.platform === 'win32') {
    buf.write('MZ', 0, 'latin1');
    buf.writeUInt32LE(0x80, 0x3c);
    buf.write('PE\0\0', 0x80, 'latin1');
    buf.writeUInt16LE(0x8664, 0x84);
    buf.writeUInt16LE(0x0022, 0x96);
    buf.writeUInt16LE(0x20b, 0x98);
  } else {
    buf.writeUInt32BE(0x7f454c46, 0);
    buf[4] = 2;
    buf[5] = 1;
    buf.writeUInt16LE(62, 18);
  }
  return buf;
}

describe('childEnvironment (offline safeguards)', () => {
  it('drops proxy, engine-download, engine-path and other inherited PRISMA_* variables', () => {
    const env = childEnvironment({
      Path: 'C:\\Windows',
      HTTP_PROXY: 'http://proxy.invalid:8080',
      HTTPS_PROXY: 'http://proxy.invalid:8080',
      http_proxy: 'http://proxy.invalid:8080',
      ALL_PROXY: 'socks5://proxy.invalid:1080',
      NO_PROXY: '*',
      npm_config_proxy: 'http://proxy.invalid:8080',
      NODE_EXTRA_CA_CERTS: 'C:\\evil\\ca.pem',
      PRISMA_SCHEMA_ENGINE_BINARY: 'C:\\evil\\schema-engine.exe',
      PRISMA_MIGRATION_ENGINE_BINARY: 'C:\\evil\\migration-engine.exe',
      PRISMA_ENGINES_MIRROR: 'http://mirror.invalid',
      PRISMA_BINARIES_MIRROR: 'http://mirror.invalid',
      PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING: '1',
      PRISMA_CLI_BINARY_TARGETS: 'windows',
      BINARY_DOWNLOAD_VERSION: 'evil',
      PRISMA_QUERY_ENGINE_LIBRARY: 'C:\\evil\\query.dll',
    });
    expect(Object.keys(env).sort()).toEqual([...BASE_CHILD_KEYS, 'Path'].sort());
    expect(JSON.stringify(env)).not.toMatch(/proxy|mirror|evil|engine|binary/i);
  });

  it('rejects an engine object that was not created by verifySchemaEngine()', () => {
    expect(() => childEnvironment({}, { path: 'C:\\evil\\schema-engine.exe' })).toThrow(/not verified/);
    expect(() => childEnvironment({}, Object.freeze({ path: 'C:\\evil\\schema-engine.exe' }))).toThrow(
      /not verified/,
    );
  });
});

describe('approved Prisma CLI identity (fixed repository manifest)', () => {
  it('loads the exact approved patched CLI identity from approved-prisma.json', () => {
    const release = approvedManifest().release as { version: string };
    expect(loadApprovedPrismaCli()).toEqual({ name: APPROVED_NAME, version: APPROVED_VERSION });
    expect(release.version).toBe(APPROVED_VERSION);
    expect(approvedPrismaCliFrom(approvedManifest())).toEqual({ name: APPROVED_NAME, version: APPROVED_VERSION });
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['an array', []],
    ['a string', 'rms/prisma-lock-approved'],
    ['a different schema', changed(['schema'], 'other/schema')],
    ['a different schemaVersion', changed(['schemaVersion'], 2)],
    ['a missing release version', changed(['release', 'version'], undefined)],
    ['a missing node_modules/prisma placement', changed(CLI_PLACEMENT, undefined)],
    ['the upstream prisma placement', changed(CLI_PLACEMENT, 'prisma')],
    ['a placement outside the release scope', changed(CLI_PLACEMENT, '@evil/prisma')],
    ['a missing approved CLI package', changed(['packages', APPROVED_NAME], undefined)],
    ['the CLI package at the upstream version', changed(['packages', APPROVED_NAME, 'version'], '7.10.1')],
    ['an upstream alias specifier', changed(['lockfile', 'rootSpecs', 'devDependencies', 'prisma'], '7.10.1')],
    [
      'an alias specifier at the wrong version',
      changed(['lockfile', 'rootSpecs', 'devDependencies', 'prisma'], `npm:${APPROVED_NAME}@7.10.1`),
    ],
  ])('rejects a manifest with %s', (_label, manifest) => {
    expect(() => approvedPrismaCliFrom(manifest)).toThrow(/Approved Prisma manifest is invalid/);
  });
});

describe('prismaEntryPoint (approved identity and containment, temp fixtures)', () => {
  it('accepts a contained CLI with exactly the approved name and version', () => {
    const root = fixtureRoot({ name: APPROVED_NAME, version: APPROVED_VERSION });
    expect(prismaEntryPoint(root).toLowerCase()).toBe(
      join(root, 'node_modules', 'prisma', 'build', 'index.js').toLowerCase(),
    );
  });

  it.each<[string | undefined, string | undefined]>([
    ['prisma', '7.10.1'],
    [APPROVED_NAME, '7.10.1'],
    [APPROVED_NAME, '7.10.1-security.2'],
    ['@evil/prisma', APPROVED_VERSION],
    [undefined, APPROVED_VERSION],
    [APPROVED_NAME, undefined],
  ])('rejects the installed identity %s@%s', (name, version) => {
    const root = fixtureRoot({ name, version });
    expect(() => prismaEntryPoint(root)).toThrow(/is not the approved @zainab-mujahid\/prisma@7\.10\.1-security\.1/);
  });

  it('rejects a missing CLI entry point', () => {
    expect(() => prismaEntryPoint(tempDir())).toThrow(/Local Prisma CLI not found/);
  });

  it('rejects node_modules/prisma redirected through a junction/symlink', () => {
    const outside = tempDir();
    writeCli(join(outside, 'prisma'), { name: APPROVED_NAME, version: APPROVED_VERSION });
    const root = tempDir();
    mkdirSync(join(root, 'node_modules'));
    symlinkSync(join(outside, 'prisma'), join(root, 'node_modules', 'prisma'), 'junction');
    expect(() => prismaEntryPoint(root)).toThrow(/resolves outside backend\/node_modules\/prisma/);
  });

  it('rejects a build directory redirected outside the package', () => {
    const outside = tempDir();
    mkdirSync(join(outside, 'build'));
    writeFileSync(join(outside, 'build', 'index.js'), '// fixture, never executed\n');
    const root = tempDir();
    const packageDir = join(root, 'node_modules', 'prisma');
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: APPROVED_NAME, version: APPROVED_VERSION }));
    symlinkSync(join(outside, 'build'), join(packageDir, 'build'), 'junction');
    expect(() => prismaEntryPoint(root)).toThrow(/resolves outside backend\/node_modules\/prisma/);
  });
});

describe('verifySchemaEngine (approved engine-verify.mjs, fail closed)', () => {
  it.each<[string, string | undefined]>([
    ['unset', undefined],
    ['empty', ''],
    ['relative', 'schema-engine.exe'],
  ])('rejects a %s PRISMA_SCHEMA_ENGINE_BINARY', async (_label, value) => {
    await expect(verifySchemaEngine({ PRISMA_SCHEMA_ENGINE_BINARY: value })).rejects.toThrow(
      /Schema engine verification failed/,
    );
  }, 30_000);

  it('rejects a path that does not exist', async () => {
    const missing = join(tempDir(), 'missing-schema-engine');
    await expect(verifySchemaEngine({ PRISMA_SCHEMA_ENGINE_BINARY: missing })).rejects.toThrow(/regular file/);
  }, 30_000);

  it('rejects a directory', async () => {
    await expect(verifySchemaEngine({ PRISMA_SCHEMA_ENGINE_BINARY: tempDir() })).rejects.toThrow(/regular file/);
  }, 30_000);

  it('rejects a well-formed binary header whose SHA-256 is not the pinned engine (never executed)', async () => {
    const fake = join(tempDir(), process.platform === 'win32' ? 'schema-engine.exe' : 'schema-engine');
    writeFileSync(fake, fakeEngineBytes());
    await expect(verifySchemaEngine({ PRISMA_SCHEMA_ENGINE_BINARY: fake })).rejects.toThrow(
      /Schema engine verification failed[\s\S]*(sha256|trusted pin)/,
    );
  }, 30_000);

  // Hard requirement: PRISMA_SCHEMA_ENGINE_BINARY must point to the verified engine (no skip).
  it('verifies the configured engine and passes exactly that verified path to Prisma', async () => {
    const engine = await verifySchemaEngine();
    expect(Object.isFrozen(engine)).toBe(true);
    expect(engine.path).toBe(process.env.PRISMA_SCHEMA_ENGINE_BINARY);
    const env = childEnvironment({ Path: 'C:\\Windows', PRISMA_SCHEMA_ENGINE_BINARY: 'C:\\evil\\x.exe' }, engine);
    expect(env.PRISMA_SCHEMA_ENGINE_BINARY).toBe(engine.path);
    expect(Object.keys(env).sort()).toEqual([...BASE_CHILD_KEYS, 'Path', 'PRISMA_SCHEMA_ENGINE_BINARY'].sort());
  }, 60_000);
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
