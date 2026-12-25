/**
 * Fresh-schema verification on the DISPOSABLE database restaurant_schema_check
 * (F02 Gate C maintenance, human-approved 2026-12-01, Approach B with refinements R1-R5).
 *
 * Run explicitly with `npm run test:db:schema-check`. Never part of `npm test` or `npm run test:db`.
 *
 * Flow (fail closed at every step):
 *   1. Offline preflight: no PG* environment overrides; backend/.env.schema-check strictly validated; its
 *      destination differs from every project database URL.
 *   2. Reference identity of restaurant_dev (read-only SELECT as restaurant_app) for the same-cluster check.
 *   3. ONE dedicated connection as restaurant_schema_checker: live guard, then a session-level advisory lock
 *      that is held through reset, Prisma deploy, diff and every assertion. Losing this connection aborts the
 *      run and kills any running Prisma child process.
 *   4. Reset: BEGIN; guard again; DROP SCHEMA public CASCADE; CREATE SCHEMA public; COMMIT.
 *   5. `prisma migrate deploy` (local CLI, no shell, allowlisted env, --config prisma.schema-check.config.ts).
 *   6. Proof Prisma hit the guarded database: _prisma_migrations rows created during this run, checksums ==
 *      local files; guard re-run on the same connection.
 * Nothing here touches restaurant_dev, restaurant-dev-shadow or restaurant_test except the read-only identity
 * SELECT in step 2. Output contains table/constraint names and counts only.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { BACKEND_ROOT } from '../../scripts/db/migration-env.ts';
import { fetchIdentity, type DatabaseIdentity } from '../../scripts/db/identity.ts';
import {
  assertDistinctFromProjectDatabases,
  assertNoPgEnvironmentOverrides,
  loadSchemaCheckTarget,
  type SchemaCheckTarget,
} from '../../scripts/db/schema-check-env.ts';
import {
  assertGuard,
  createSchemaCheckClient,
  evaluateGuard,
  readGuardFacts,
  releaseSchemaCheckLock,
  resetPublicSchema,
  tryAcquireSchemaCheckLock,
} from '../../scripts/db/schema-check-guard.ts';
import { parseCreatedObjects, runPrisma, summarizePrismaOutput } from '../../scripts/db/schema-check-prisma.ts';
import { safeErrorCode } from '../../scripts/db/safe-error.ts';
import { APPLICATION_TABLES, CHECK_CONSTRAINTS } from '../contracts/check-constraints.ts';
import { runtimeUrl } from '../db/db-helpers.ts';
import { comparePrivileges, RUNTIME_ROLE } from '../../scripts/db/privilege-contract.ts';
import { readPrivilegeSnapshot } from '../../scripts/db/privilege-snapshot.ts';

/** Tables Gate C (F02) has always required; the fresh schema must contain at least these. */
const GATE_C_TABLES = [
  'users',
  'staff_setup_tokens',
  'restaurant_tables',
  'menu_categories',
  'menu_items',
  'ingredients',
  'recipe_ingredients',
  'orders',
  'order_items',
  'order_ingredient_requirements',
  'inventory_movements',
  'payments',
  'staff_sessions',
  'stock_alerts',
  'image_uploads',
  'image_cleanup',
  'restaurant_settings',
];

const MIGRATIONS_DIR = join(BACKEND_ROOT, 'prisma', 'migrations');
const MIGRATIONS = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

const localChecksum = (name: string): string =>
  createHash('sha256')
    .update(readFileSync(join(MIGRATIONS_DIR, name, 'migration.sql')))
    .digest('hex');

describe('Fresh schema from approved migrations (restaurant_schema_checker @ restaurant_schema_check)', () => {
  let target: SchemaCheckTarget;
  let dev: DatabaseIdentity;
  let client: pg.Client | undefined;
  let locked = false;
  const controller = new AbortController();
  let connectionLost = false;
  let runStartedAt = '';
  let expected: { tables: string[]; enums: string[] };

  const ensureConnected = (): void => {
    if (connectionLost || controller.signal.aborted) throw new Error('Schema-check lock connection was lost; aborted.');
  };

  const db = (): pg.Client => {
    ensureConnected();
    if (client === undefined) throw new Error('Schema-check connection is not open.');
    return client;
  };

  beforeAll(async () => {
    // 1. Offline preflight.
    assertNoPgEnvironmentOverrides();
    target = loadSchemaCheckTarget();
    assertDistinctFromProjectDatabases(target);

    // 2. Reference identity of restaurant_dev (read-only SELECT).
    try {
      dev = await fetchIdentity(runtimeUrl());
    } catch (error: unknown) {
      // The driver error is deliberately NOT attached as `cause`: it may contain connection details.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`Cannot read the restaurant_dev reference identity [${safeErrorCode(error)}].`);
    }
    if (dev.database !== 'restaurant_dev') throw new Error('Reference identity is not restaurant_dev; refusing.');

    // 3. One dedicated, guarded connection that holds the advisory lock for the whole run.
    const connection = createSchemaCheckClient(target, 'f02-fresh-schema-check');
    const lose = (): void => {
      connectionLost = true;
      controller.abort();
    };
    connection.on('error', lose);
    connection.on('end', lose);
    try {
      await connection.connect();
    } catch (error: unknown) {
      connection.removeAllListeners();
      // eslint-disable-next-line preserve-caught-error -- driver errors may contain connection details
      throw new Error(`Cannot connect to restaurant_schema_check [${safeErrorCode(error)}]. Was the human setup done?`);
    }
    client = connection;
    await assertGuard(db(), dev);
    locked = await tryAcquireSchemaCheckLock(db());
    if (!locked) throw new Error('Another schema-check run holds the advisory lock; refusing to run concurrently.');

    // 4. Guarded reset in one transaction.
    runStartedAt = (await db().query<{ t: string }>('SELECT clock_timestamp()::text AS t')).rows[0]?.t ?? '';
    await resetPublicSchema(db(), dev);
    console.log('[schema-check] public schema reset inside the guarded transaction');

    // 5. Real Prisma deploy of the approved migrations.
    const deploy = await runPrisma(['migrate', 'deploy'], controller.signal);
    ensureConnected();
    if (deploy.aborted || deploy.exitCode !== 0) {
      throw new Error(
        `prisma migrate deploy failed (exit ${String(deploy.exitCode)}; ${summarizePrismaOutput(deploy.stdout + deploy.stderr)})`,
      );
    }
    console.log(`[schema-check] prisma migrate deploy exit 0 (${MIGRATIONS.length} migrations on disk)`);

    // 6. Same connection, same database: guard again.
    await assertGuard(db(), dev);

    // Independent expectation: tables/enums Prisma would create from schema.prisma (offline, no connection).
    const diff = await runPrisma(
      ['migrate', 'diff', '--from-empty', '--to-schema', 'prisma/schema.prisma', '--script'],
      controller.signal,
    );
    ensureConnected();
    if (diff.exitCode !== 0) throw new Error(`offline migrate diff failed (${summarizePrismaOutput(diff.stderr)})`);
    expected = parseCreatedObjects(diff.stdout);
  }, 300_000);

  afterAll(async () => {
    controller.abort();
    if (client !== undefined) {
      client.removeAllListeners('end');
      if (locked && !connectionLost) await releaseSchemaCheckLock(client).catch(() => undefined);
      await client.end().catch(() => undefined);
    }
  });

  it('Prisma applied every approved migration to THIS database during this run (checksums == local files)', async () => {
    const result = await db().query<{
      migration_name: string;
      checksum: string;
      finished: boolean;
      rolled_back: boolean;
      has_logs: boolean;
      applied_steps_count: number;
      during_run: boolean;
    }>(
      `SELECT migration_name, checksum, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back,
              logs IS NOT NULL AS has_logs, applied_steps_count, started_at >= $1::timestamptz AS during_run
         FROM public._prisma_migrations ORDER BY migration_name COLLATE "C"`,
      [runStartedAt],
    );
    expect(result.rows.map((row) => row.migration_name)).toEqual(MIGRATIONS);
    for (const row of result.rows) {
      expect(row, row.migration_name).toEqual({
        migration_name: row.migration_name,
        checksum: localChecksum(row.migration_name),
        finished: true,
        rolled_back: false,
        has_logs: false,
        applied_steps_count: 1,
        during_run: true,
      });
    }
  });

  it('has exactly the expected tables: no missing and no unexpected table (independent sources)', async () => {
    const actual = (
      await db().query<{ name: string }>(
        `SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY 1`,
      )
    ).rows.map((row) => row.name);
    const expectedTables = new Set(expected.tables);
    const missing = expected.tables.filter((t) => !actual.includes(t));
    const unexpected = actual.filter((t) => !expectedTables.has(t) && t !== '_prisma_migrations');
    expect({ missing, unexpected }).toEqual({ missing: [], unexpected: [] });
    expect(expected.tables).toEqual([...APPLICATION_TABLES].sort());
    expect(GATE_C_TABLES.filter((t) => !expectedTables.has(t))).toEqual([]);
    expect(actual).toContain('_prisma_migrations');
  });

  it('has exactly the expected enum types', async () => {
    const actual = (
      await db().query<{ name: string }>(
        `SELECT t.typname::text AS name FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = 'public' AND t.typtype = 'e' ORDER BY t.typname COLLATE "C"`,
      )
    ).rows.map((row) => row.name);
    expect(actual).toEqual(expected.enums);
  });

  it('matches schema.prisma exactly (prisma migrate diff --from-config-datasource --exit-code = 0)', async () => {
    const diff = await runPrisma(
      ['migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--exit-code'],
      controller.signal,
    );
    ensureConnected();
    expect(diff.aborted).toBe(false);
    expect(diff.exitCode, summarizePrismaOutput(diff.stderr)).toBe(0);
    await assertGuard(db(), dev);
  });

  it('the migration chain alone reproduces the runtime privilege contract (Maintenance Phase 5, D1/D6)', async () => {
    // The schema-check role owns every object here (it ran the migrations); restaurant_app is the cluster-wide runtime
    // role the migrations grant to. Database-level and schema-owner facts are provisioned by the human and are not
    // compared here (migration-only mode); everything the migrations create is compared exactly.
    const owner = (await db().query<{ role: string }>('SELECT current_user::text AS role')).rows[0]?.role ?? '';
    const snapshot = await readPrivilegeSnapshot(db(), RUNTIME_ROLE, owner);
    expect(comparePrivileges(snapshot, { owner, mode: 'migration-only' })).toEqual([]);
  });

  it('every application table is empty, except the approved restaurant_settings singleton (MP3 D6)', async () => {
    const nonEmpty: string[] = [];
    for (const table of APPLICATION_TABLES) {
      if (table === 'restaurant_settings') continue;
      const result = await db().query<{ n: number }>(`SELECT count(*)::int AS n FROM public."${table}"`);
      if (result.rows[0]?.n !== 0) nonEmpty.push(table);
    }
    expect(nonEmpty).toEqual([]);
    // The MP3 migration inserts exactly one row (id 1, defaults only): no logo, nothing else.
    const settings = await db().query<{ id: number; logo_key: string | null; logo_updated_at: Date | null }>(
      'SELECT id, logo_key, logo_updated_at FROM public."restaurant_settings"',
    );
    expect(settings.rows).toEqual([{ id: 1, logo_key: null, logo_updated_at: null }]);
  });

  it('CHECK constraints equal the reviewed contract exactly (names, tables, definitions, validated)', async () => {
    const actual = (
      await db().query<{ table: string; name: string; def: string; validated: boolean }>(
        `SELECT cl.relname::text AS "table", co.conname::text AS name, pg_get_constraintdef(co.oid) AS def,
                co.convalidated AS validated
           FROM pg_constraint co JOIN pg_class cl ON cl.oid = co.conrelid JOIN pg_namespace n ON n.oid = cl.relnamespace
          WHERE n.nspname = 'public' AND co.contype = 'c' ORDER BY co.conname COLLATE "C"`,
      )
    ).rows;
    const contract = [...CHECK_CONSTRAINTS]
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((c) => ({ table: c.table, name: c.name, def: c.canonical, validated: true }));
    expect(actual).toEqual(contract);
  });

  it('PostgreSQL deparses every reviewed migration source to the contract canonical form (rolled back)', async () => {
    const mismatches: string[] = [];
    await db().query('BEGIN');
    try {
      let index = 0;
      for (const contract of CHECK_CONSTRAINTS) {
        index += 1;
        const probe = `contract_probe_${index}`;
        // Static reviewed text from the committed contract file (validated identifiers), never external input.
        if (!/^[a-z_]+$/.test(contract.table)) throw new Error('unexpected table name');
        await db().query(`ALTER TABLE public."${contract.table}" ADD CONSTRAINT "${probe}" CHECK (${contract.source})`);
        const def = (
          await db().query<{ def: string }>(
            `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass`,
            [probe, `public."${contract.table}"`],
          )
        ).rows[0]?.def;
        if (def !== contract.canonical) mismatches.push(contract.name);
      }
    } finally {
      await db().query('ROLLBACK');
    }
    expect(mismatches).toEqual([]);
    const leftovers = await db().query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_constraint WHERE conname LIKE 'contract\\_probe\\_%'",
    );
    expect(leftovers.rows[0]?.n).toBe(0);
  });

  describe('live negative safety checks (read-only)', () => {
    it('a second run cannot take the advisory lock while this run holds it', async () => {
      const second = createSchemaCheckClient(target, 'f02-fresh-schema-check-probe');
      await second.connect();
      try {
        expect(await tryAcquireSchemaCheckLock(second)).toBe(false);
      } finally {
        await second.end();
      }
    });

    it('the guard refuses the maintenance database postgres (no DDL is attempted there)', async () => {
      const other = createSchemaCheckClient(target, 'f02-fresh-schema-check-negative', 'postgres');
      await other.connect();
      try {
        await other.query('SET default_transaction_read_only = on');
        const violations = evaluateGuard(await readGuardFacts(other), dev);
        expect(violations).toContain('database is "postgres", not restaurant_schema_check');
        expect(violations).toContain('database marker comment is missing or wrong');
        await expect(assertGuard(other, dev)).rejects.toThrow(/refused/);
      } finally {
        await other.end();
      }
    });

    it('the guard still passes on the locked connection after all Prisma commands', async () => {
      await expect(assertGuard(db(), dev)).resolves.toMatchObject({ database: 'restaurant_schema_check' });
    });
  });
});
