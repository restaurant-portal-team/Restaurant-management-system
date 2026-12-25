/**
 * OFFLINE safety checks for Prisma migration SQL files (no database connection).
 *
 * Guards the approved F02 migration policy:
 * - every migration is wrapped in exactly one explicit BEGIN ... COMMIT;
 * - no destructive or non-transactional statements and no privilege/role changes;
 * - the hand-written CHECK constraints for business invariants are present;
 * - the Prisma-generated block matches what `prisma migrate diff --from-empty --to-schema` produces
 *   offline from the current schema (detects schema/migration drift without touching any database);
 * - the applied initial migration is byte-for-byte unchanged (checksum recorded at Gate B);
 * - DROP is forbidden everywhere, with TWO narrowly scoped, human-approved exceptions: (Q1b) the remediation
 *   migration may DROP + re-ADD exactly three named CHECK constraints; (Maintenance Phase 2, 2026-12-25) the outbox
 *   removal migration may drop exactly the notification_outbox foreign key, table and enum, without CASCADE.
 * - Privilege statements, INSERT and functions are forbidden everywhere, with ONE human-approved exception
 *   (Maintenance Phase 3, decision D6, 2026-12-25): the image management migration may contain exactly the singleton
 *   restaurant_settings INSERT, the purge_image_records() retention function and the listed GRANT/REVOKE statements.
 *
 * The offline drift diff runs Prisma ONLY through the approved SM-01 execution pattern (same as
 * check-contract.spec.ts): the contained, approved patched local CLI (prismaEntryPoint), a schema engine verified
 * by verifySchemaEngine() (no download or cache fallback) and the allowlisted childEnvironment() (no database
 * URLs, PG*, proxy or inherited PRISMA_* variables). Any verification failure fails the test before Prisma starts.
 */
import { createHash } from 'node:crypto';
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKEND_ROOT } from './migration-env.ts';
import {
  childEnvironment,
  prismaEntryPoint,
  verifySchemaEngine,
  type VerifiedSchemaEngine,
} from './schema-check-prisma.ts';

const MIGRATIONS_DIR = join(BACKEND_ROOT, 'prisma', 'migrations');
const INIT_MIGRATION = '20261116145432_init_schema';
/** SHA-256 of the initial migration as applied at Gate B (recorded in _prisma_migrations.checksum). */
const INIT_MIGRATION_SHA256 = 'dd7664b88aae285edacfa666b6985ae9ce9ecc4d71cdd34c3730b389183230f9';

/** Human-approved Q1b exception: the ONLY migration allowed to DROP anything, and only these constraints. */
const REMEDIATION_MIGRATION = '20261116153418_name_key_builtin_lower';
const REMEDIATION_ALLOWED_DROPS = [
  'menu_categories_name_key_normalised_chk',
  'menu_items_name_key_normalised_chk',
  'ingredients_name_key_normalised_chk',
] as const;

/** F03 (decision D1): additive staff_sessions table. */
const SESSIONS_MIGRATION = '20261120100000_staff_sessions';

/** F08 (human-approved 2026-12-10): additive stock_version and idempotency columns. */
const F08_MIGRATION = '20261210120000_f08_stock_version_idempotency';

/** F17 (human-approved 2026-12-24): additive stock_alerts and notification_outbox tables. */
const F17_MIGRATION = '20261224120000_f17_stock_alerts_outbox';

/** Maintenance Phase 2 (human-approved 2026-12-25, Decision 1 Option B): drops the obsolete e-mail outbox. */
const MP2_MIGRATION = '20261225120000_mp2_drop_notification_outbox';
const MP2_ALLOWED_DROPS = [
  'ALTER TABLE "notification_outbox" DROP CONSTRAINT "notification_outbox_alert_id_fkey";',
  'DROP TABLE "notification_outbox" RESTRICT;',
  'DROP TYPE "notification_outbox_status" RESTRICT;',
] as const;

/** Maintenance Phase 3 (human-approved 2026-12-25, decision D6): additive image tables, singleton, retention, privileges. */
const MP3_MIGRATION = '20261225130000_mp3_image_management';
const MP3_ALLOWED_PRIVILEGED = [
  'INSERT INTO "restaurant_settings" ("id") VALUES (1)',
  'REVOKE ALL ON FUNCTION "purge_image_records"() FROM PUBLIC',
  'GRANT EXECUTE ON FUNCTION "purge_image_records"() TO restaurant_app',
  'REVOKE DELETE ON TABLE "image_uploads", "image_cleanup" FROM restaurant_app',
  'REVOKE INSERT, DELETE ON TABLE "restaurant_settings" FROM restaurant_app',
] as const;
/** The single approved function statement (whole CREATE FUNCTION ... $purge$ body $purge$). */
const MP3_FUNCTION = /^CREATE FUNCTION "purge_image_records"\(\) RETURNS integer LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS \$purge\$.*\$purge\$$/;

/** Removes the approved DROP CONSTRAINT clauses (remediation migration only) before forbidden-statement scans. */
function withoutApprovedDrops(folder: string, code: string): string {
  if (folder === MP3_MIGRATION) {
    return sqlStatements(code)
      .filter((s) => !(MP3_ALLOWED_PRIVILEGED as readonly string[]).includes(s) && !MP3_FUNCTION.test(s))
      .join(';\n');
  }
  if (folder === MP2_MIGRATION) return MP2_ALLOWED_DROPS.reduce((result, drop) => result.replace(drop, ''), code);
  if (folder !== REMEDIATION_MIGRATION) return code;
  let result = code;
  for (const name of REMEDIATION_ALLOWED_DROPS) {
    result = result.replace(new RegExp(`DROP CONSTRAINT "${name}",`, 'g'), '');
  }
  return result;
}

const GENERATED_START = '-- ===== BEGIN PRISMA-GENERATED';
const GENERATED_END = '-- ===== END PRISMA-GENERATED =====';

function migrationFolders(): string[] {
  return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function readMigration(folder: string): string {
  return readFileSync(join(MIGRATIONS_DIR, folder, 'migration.sql'), 'utf8');
}

/** SQL without line comments, for statement-level checks. */
function stripComments(sql: string): string {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');
}

/** Individual SQL statements (comments removed, whitespace normalised) for order-insensitive comparison. */
function sqlStatements(sql: string): string[] {
  return stripComments(sql.replace(/\r/g, ''))
    .split(';')
    .map((statement) => statement.trim().replace(/\s+/g, ' '))
    .filter(Boolean);
}

const ADD_COLUMNS = /^ALTER TABLE "([a-z_]+)" (ADD COLUMN .+)$/;
const COLUMN_DEFINITION = /^"[a-z_]+" [A-Za-z0-9_"(),. ]+$/;

/**
 * Folds approved additive `ALTER TABLE "t" ADD COLUMN ...` statements (Prisma-generated, in a LATER migration) into the
 * earlier `CREATE TABLE "t"` statement, at the position `prisma migrate diff --from-empty` uses (after the last column,
 * before the primary-key constraint). Strict: an ALTER TABLE that is not purely ADD COLUMN is left unchanged (so it must
 * match the fresh diff verbatim), and an ADD COLUMN whose definition or target CREATE TABLE cannot be recognised throws
 * instead of being discarded. Column types, defaults and nullability are compared verbatim afterwards.
 */
function foldAdditiveColumns(statements: string[]): string[] {
  const result = [...statements];
  for (let i = 0; i < result.length; i += 1) {
    const match = ADD_COLUMNS.exec(result[i] ?? '');
    if (!match) continue;
    const table = match[1] ?? '';
    const definitions = (match[2] ?? '').split(/, ?ADD COLUMN /).map((d) => d.replace(/^ADD COLUMN /, '').trim());
    for (const definition of definitions) {
      if (!COLUMN_DEFINITION.test(definition)) throw new Error(`Unrecognised ADD COLUMN definition on ${table}`);
    }
    const createIndex = result.findIndex((st) => st.startsWith(`CREATE TABLE "${table}" (`));
    if (createIndex === -1 || createIndex > i) throw new Error(`ADD COLUMN on ${table} without an earlier CREATE TABLE`);
    const pkey = `CONSTRAINT "${table}_pkey"`;
    const create = result[createIndex] ?? '';
    if (create.split(pkey).length !== 2) throw new Error(`CREATE TABLE ${table} has no single primary-key constraint`);
    result[createIndex] = create.replace(pkey, `${definitions.join(', ')}, ${pkey}`);
    result.splice(i, 1);
    i -= 1;
  }
  return result;
}

/**
 * Removes the generated statements of tables and enums a later migration drops (Maintenance Phase 2: the
 * notification_outbox table, its indexes and foreign key, and the notification_outbox_status enum). Only exact
 * "DROP TABLE" / "DROP TYPE" statements count, so an unexpected drop still shows up as drift.
 */
function withoutDroppedObjects(statements: string[], allStatements: string[]): string[] {
  const tables = allStatements.flatMap((s) => /^DROP TABLE "([a-z_]+)" RESTRICT$/.exec(s)?.[1] ?? []);
  const types = allStatements.flatMap((s) => /^DROP TYPE "([a-z_]+)" RESTRICT$/.exec(s)?.[1] ?? []);
  return statements.filter(
    (s) =>
      !tables.some((t) => s.startsWith(`CREATE TABLE "${t}" `) || s.includes(` ON "${t}"(`) || s.startsWith(`ALTER TABLE "${t}" `)) &&
      !types.some((t) => s.startsWith(`CREATE TYPE "${t}" `)),
  );
}

function generatedBlock(sql: string): string {
  const start = sql.indexOf(GENERATED_START);
  const end = sql.indexOf(GENERATED_END);
  if (start === -1 || end === -1 || end < start) throw new Error('generated block markers missing');
  const afterMarkerLine = sql.indexOf('\n', start) + 1;
  return sql.slice(afterMarkerLine, end).trim();
}

/** Offline diff arguments: the schema file only (no database URL, no migrations directory, no shadow database). */
function offlineDiffArgs(cliEntry: string): string[] {
  return [cliEntry, 'migrate', 'diff', '--from-empty', '--to-schema', join(BACKEND_ROOT, 'prisma', 'schema.prisma'), '--script'];
}

/** Child options: allowlisted environment carrying ONLY a verifySchemaEngine()-issued engine path; no shell. */
function offlineDiffOptions(parent: NodeJS.ProcessEnv, engine: VerifiedSchemaEngine): ExecFileSyncOptionsWithStringEncoding {
  return {
    cwd: BACKEND_ROOT,
    encoding: 'utf8',
    env: childEnvironment(parent, engine),
    stdio: ['ignore', 'pipe', 'ignore'],
    shell: false,
    windowsHide: true,
  };
}

/**
 * Runs the offline drift diff (fail closed, in this order):
 * 1. verifySchemaEngine(parent): the pinned engine, verified by the approved engine-verify.mjs, or a thrown error;
 * 2. prismaEntryPoint(): the contained local CLI with exactly the approved patched name and version, or a thrown error;
 * 3. offlineDiffOptions(): allowlisted child environment with only the verified engine path.
 * Prisma is started only after all three succeed; there is no download, cache or fallback path.
 */
async function runOfflineDiff(parent: NodeJS.ProcessEnv = process.env): Promise<string> {
  const engine = await verifySchemaEngine(parent);
  const cliEntry = prismaEntryPoint();
  return execFileSync(process.execPath, offlineDiffArgs(cliEntry), offlineDiffOptions(parent, engine));
}

describe('Prisma migrations (offline)', () => {
  it('has a PostgreSQL migration lock file', () => {
    const lock = readFileSync(join(MIGRATIONS_DIR, 'migration_lock.toml'), 'utf8');
    expect(lock).toMatch(/provider\s*=\s*"postgresql"/);
  });

  it('contains the approved initial migration', () => {
    expect(migrationFolders()).toContain(INIT_MIGRATION);
    expect(existsSync(join(MIGRATIONS_DIR, INIT_MIGRATION, 'migration.sql'))).toBe(true);
  });

  describe.each(migrationFolders())('%s', (folder) => {
    const sql = readMigration(folder);
    const code = stripComments(sql);

    it('is ASCII-only with LF line endings', () => {
      expect(Buffer.from(sql, 'utf8').every((byte) => byte <= 0x7f)).toBe(true);
      expect(sql.includes('\r')).toBe(false);
    });

    it('is wrapped in exactly one explicit transaction', () => {
      const statements = code
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean);
      expect(statements[0]).toBe('BEGIN');
      expect(statements.at(-1)).toBe('COMMIT');
      expect(code.match(/^\s*BEGIN\s*;/gim)).toHaveLength(1);
      expect(code.match(/^\s*COMMIT\s*;/gim)).toHaveLength(1);
      expect(code).not.toMatch(/\bROLLBACK\b|\bSAVEPOINT\b/i);
    });

    it('sets local lock and statement timeouts', () => {
      expect(code).toMatch(/SET LOCAL lock_timeout\s*=/);
      expect(code).toMatch(/SET LOCAL statement_timeout\s*=/);
    });

    it('contains no destructive, non-transactional or privilege statements', () => {
      const scanned = withoutApprovedDrops(folder, code);
      const forbidden: [string, RegExp][] = [
        ['DROP', /\bDROP\b/i],
        ['TRUNCATE', /\bTRUNCATE\b/i],
        ['DELETE FROM', /\bDELETE\s+FROM\b/i],
        ['UPDATE statement', /^\s*UPDATE\s/im],
        ['INSERT', /\bINSERT\s+INTO\b/i],
        ['CONCURRENTLY', /\bCONCURRENTLY\b/i],
        ['ALTER TYPE', /\bALTER\s+TYPE\b/i],
        ['GRANT', /\bGRANT\b/i],
        ['REVOKE', /\bREVOKE\b/i],
        ['ROLE changes', /\b(CREATE|ALTER|DROP)\s+ROLE\b/i],
        ['EXTENSION', /\bCREATE\s+EXTENSION\b/i],
        ['VACUUM', /\bVACUUM\b/i],
      ];
      for (const [name, pattern] of forbidden) {
        expect(pattern.test(scanned), `forbidden statement: ${name}`).toBe(false);
      }
    });
  });

  it('keeps the applied initial migration byte-for-byte unchanged (Gate B checksum)', () => {
    const digest = createHash('sha256')
      .update(readFileSync(join(MIGRATIONS_DIR, INIT_MIGRATION, 'migration.sql')))
      .digest('hex');
    expect(digest).toBe(INIT_MIGRATION_SHA256);
  });

  it('allows DROP CONSTRAINT in no migration other than the two approved exceptions', () => {
    for (const folder of migrationFolders()) {
      if (folder === REMEDIATION_MIGRATION || folder === MP2_MIGRATION) continue;
      expect(stripComments(readMigration(folder)), folder).not.toMatch(/DROP\s+CONSTRAINT/i);
    }
  });

  describe('Q1b remediation migration (narrow DROP CONSTRAINT exception)', () => {
    const code = stripComments(readMigration(REMEDIATION_MIGRATION));

    it('exists and sorts after the initial migration', () => {
      const folders = migrationFolders();
      expect(folders).toContain(REMEDIATION_MIGRATION);
      expect(folders.indexOf(REMEDIATION_MIGRATION)).toBeGreaterThan(folders.indexOf(INIT_MIGRATION));
    });

    it('drops exactly the three approved constraints, each once', () => {
      const dropped = [...code.matchAll(/DROP\s+CONSTRAINT\s+"([a-z_]+)"/gi)].map((m) => m[1]);
      expect(dropped.sort()).toEqual([...REMEDIATION_ALLOWED_DROPS].sort());
      expect(code).not.toMatch(/DROP\s+(TABLE|COLUMN|INDEX|SCHEMA|TYPE|SEQUENCE|VIEW|FUNCTION|TRIGGER)/i);
      expect(code).not.toMatch(/\bIF\s+EXISTS\b/i);
    });

    it('re-adds each constraint with the same name in the SAME ALTER TABLE statement using pg_c_utf8', () => {
      const tableOf: Record<(typeof REMEDIATION_ALLOWED_DROPS)[number], string> = {
        menu_categories_name_key_normalised_chk: 'menu_categories',
        menu_items_name_key_normalised_chk: 'menu_items',
        ingredients_name_key_normalised_chk: 'ingredients',
      };
      for (const name of REMEDIATION_ALLOWED_DROPS) {
        const statement = new RegExp(
          String.raw`ALTER TABLE "${tableOf[name]}"\s+DROP CONSTRAINT "${name}",\s+ADD CONSTRAINT "${name}"\s+` +
            String.raw`CHECK \("name_key" = lower\(btrim\("name"\) COLLATE "pg_c_utf8"\)\);`,
        );
        expect(code, name).toMatch(statement);
      }
    });

    it('contains only the three ALTER TABLE statements besides BEGIN/SET LOCAL/COMMIT', () => {
      const statements = code
        .split(';')
        .map((s) => s.trim().replace(/\s+/g, ' '))
        .filter(Boolean);
      const other = statements.filter((s) => !/^(BEGIN|COMMIT|SET LOCAL |ALTER TABLE )/.test(s));
      expect(other).toEqual([]);
      expect(statements.filter((s) => s.startsWith('ALTER TABLE '))).toHaveLength(3);
      expect(code).not.toMatch(/\b(CREATE|INSERT|UPDATE|DELETE)\b/i);
    });
  });

  describe('initial migration content', () => {
    const sql = readMigration(INIT_MIGRATION);

    it('creates every table with a primary key', () => {
      const tables = [...sql.matchAll(/CREATE TABLE "([a-z_]+)"/g)].map((m) => m[1]);
      expect(tables.sort()).toEqual(
        [
          'inventory_movements',
          'ingredients',
          'menu_categories',
          'menu_items',
          'order_ingredient_requirements',
          'order_items',
          'orders',
          'payments',
          'recipe_ingredients',
          'restaurant_tables',
          'staff_setup_tokens',
          'users',
        ].sort(),
      );
      for (const table of tables) {
        expect(sql).toContain(`CONSTRAINT "${table}_pkey" PRIMARY KEY`);
      }
    });

    it('uses ON DELETE RESTRICT for every foreign key', () => {
      const fks = sql.match(/FOREIGN KEY .*$/gm) ?? [];
      // users 1, staff_setup_tokens 1, menu_items 1, recipe_ingredients 2, orders 5, order_items 2,
      // order_ingredient_requirements 2, inventory_movements 3, payments 2
      expect(fks.length).toBe(19);
      for (const fk of fks) expect(fk).toMatch(/ON DELETE RESTRICT ON UPDATE RESTRICT;$/);
    });

    it('contains the approved invariant CHECK constraints', () => {
      const required = [
        'users_email_normalised_chk',
        'users_active_requires_setup_chk',
        'menu_categories_name_key_normalised_chk',
        'menu_items_name_key_normalised_chk',
        'ingredients_stock_non_negative_chk',
        'ingredients_name_key_normalised_chk',
        'recipe_ingredients_quantity_positive_chk',
        'orders_accepted_state_chk',
        'orders_pending_not_accepted_chk',
        'orders_cancelled_state_chk',
        'order_items_quantity_positive_chk',
        'inventory_movements_balance_non_negative_chk',
        'inventory_movements_sign_by_type_chk',
        'inventory_movements_stock_out_order_chk',
        'inventory_movements_reason_required_chk',
        'payments_discount_range_chk',
        'payments_total_consistent_chk',
      ];
      for (const name of required) expect(sql).toContain(`"${name}"`);
      expect(sql.match(/ADD CONSTRAINT "[a-z_]+_chk"/g)).toHaveLength(41);
    });

    it('enforces case-insensitive name uniqueness via name_key unique indexes (decision Q1)', () => {
      expect(sql).toContain(
        'CREATE UNIQUE INDEX "menu_categories_name_key_key" ON "menu_categories"("name_key");',
      );
      expect(sql).toContain(
        'CREATE UNIQUE INDEX "menu_items_category_id_name_key_key" ON "menu_items"("category_id", "name_key");',
      );
      expect(sql).toContain('CREATE UNIQUE INDEX "ingredients_name_key_key" ON "ingredients"("name_key");');
      // The old case-sensitive unique indexes must not exist.
      expect(sql).not.toMatch(/ON "menu_categories"\("name"\)/);
      expect(sql).not.toMatch(/ON "menu_items"\("category_id", "name"\)/);
      expect(sql).not.toMatch(/ON "ingredients"\("name"\)/);
      // users 3, staff_setup_tokens 2, restaurant_tables 2, menu_categories 1, menu_items 2, ingredients 1,
      // recipe_ingredients 1, orders 9, order_items 2, order_ingredient_requirements 1,
      // inventory_movements 3, payments 3  (primary keys are table constraints, not counted here)
      expect(sql.match(/CREATE (UNIQUE )?INDEX/g)).toHaveLength(30);
    });

    it('does NOT encode changeable business policy as DB constraints (decision A1 and review)', () => {
      expect(sql).not.toMatch(/payment_status.{0,40}SERVED/s);
      expect(sql).not.toMatch(/"quantity" BETWEEN/);
      expect(sql).not.toMatch(/"price" > 0/);
    });
  });

  describe('F03 staff sessions migration (decision D1)', () => {
    const code = stripComments(readMigration(SESSIONS_MIGRATION));

    it('exists and sorts after the F02 migrations', () => {
      const folders = migrationFolders();
      expect(folders).toContain(SESSIONS_MIGRATION);
      expect(folders.indexOf(SESSIONS_MIGRATION)).toBeGreaterThan(folders.indexOf(REMEDIATION_MIGRATION));
    });

    it('only creates the staff_sessions table, its indexes, FK and CHECK constraints', () => {
      expect([...code.matchAll(/CREATE TABLE "([a-z_]+)"/g)].map((m) => m[1])).toEqual(['staff_sessions']);
      expect(code.match(/CREATE (UNIQUE )?INDEX/g)).toHaveLength(2);
      const statements = code
        .split(';')
        .map((s) => s.trim().replace(/\s+/g, ' '))
        .filter(Boolean);
      const other = statements.filter(
        (s) => !/^(BEGIN|COMMIT|SET LOCAL |CREATE TABLE "staff_sessions"|CREATE (UNIQUE )?INDEX |ALTER TABLE "staff_sessions" )/.test(s),
      );
      expect(other).toEqual([]);
    });

    it('uses ON DELETE RESTRICT and stores only a hex SHA-256 token hash', () => {
      expect(code).toMatch(/FOREIGN KEY \("user_id"\) REFERENCES "users"\("id"\) ON DELETE RESTRICT ON UPDATE RESTRICT;/);
      expect(code).toContain(`CHECK ("token_hash" ~ '^[0-9a-f]{64}$')`);
      expect(code.match(/ADD CONSTRAINT "staff_sessions_[a-z_]+_chk"/g)).toHaveLength(4);
    });
  });

  describe('F08 stock version and idempotency migration (approved 2026-12-10)', () => {
    const code = stripComments(readMigration(F08_MIGRATION));
    const statements = code
      .split(';')
      .map((st) => st.trim().replace(/\s+/g, ' '))
      .filter(Boolean);

    it('exists and sorts after the F03 migration', () => {
      const folders = migrationFolders();
      expect(folders).toContain(F08_MIGRATION);
      expect(folders.indexOf(F08_MIGRATION)).toBeGreaterThan(folders.indexOf(SESSIONS_MIGRATION));
    });

    it('is additive only: exactly the approved columns, one unique index and three CHECK constraints', () => {
      expect(statements).toEqual([
        'BEGIN',
        "SET LOCAL lock_timeout = '5s'",
        "SET LOCAL statement_timeout = '60s'",
        'ALTER TABLE "ingredients" ADD COLUMN "stock_version" BIGINT NOT NULL DEFAULT 0',
        'ALTER TABLE "inventory_movements" ADD COLUMN "idempotency_key" UUID, ADD COLUMN "request_hash" CHAR(64)',
        'CREATE UNIQUE INDEX "inventory_movements_idempotency_key_key" ON "inventory_movements"("idempotency_key")',
        'ALTER TABLE "ingredients" ADD CONSTRAINT "ingredients_stock_version_non_negative_chk" CHECK ("stock_version" >= 0)',
        'ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_idempotency_pair_chk" CHECK (("idempotency_key" IS NULL) = ("request_hash" IS NULL)), ADD CONSTRAINT "inventory_movements_request_hash_format_chk" CHECK ("request_hash" IS NULL OR "request_hash" ~ \'^[0-9a-f]{64}$\')',
        'COMMIT',
      ]);
    });
  });

  describe('F17 stock alerts and outbox migration (approved 2026-12-24)', () => {
    const sql = readMigration(F17_MIGRATION);
    const code = stripComments(sql);
    const statements = sqlStatements(sql);

    it('exists and is followed only by the Maintenance Phase 2 removal and the Maintenance Phase 3 additions', () => {
      expect(migrationFolders().slice(-3)).toEqual([F17_MIGRATION, MP2_MIGRATION, MP3_MIGRATION]);
    });

    it('is additive only: three enums, two tables, five indexes and ALTER TABLE on the two new tables only', () => {
      const other = statements.filter(
        (s) =>
          !/^(BEGIN|COMMIT|SET LOCAL |CREATE TYPE |CREATE TABLE "(stock_alerts|notification_outbox)" |CREATE (UNIQUE )?INDEX "(stock_alerts|notification_outbox)_|ALTER TABLE "(stock_alerts|notification_outbox)" ADD CONSTRAINT )/.test(s),
      );
      expect(other).toEqual([]);
      expect(statements.filter((s) => s.startsWith('CREATE TYPE '))).toHaveLength(3);
      expect(statements.filter((s) => s.startsWith('CREATE TABLE '))).toHaveLength(2);
      expect(statements.filter((s) => /^CREATE (UNIQUE )?INDEX /.test(s))).toHaveLength(5);
    });

    it('allows one open episode per ingredient and one event per episode and severity', () => {
      expect(code).toContain('CREATE UNIQUE INDEX "stock_alerts_open_key_key" ON "stock_alerts"("open_key");');
      expect(code).toContain(
        'CREATE UNIQUE INDEX "notification_outbox_alert_id_severity_key" ON "notification_outbox"("alert_id", "severity");',
      );
    });

    it('uses ON DELETE RESTRICT for its three foreign keys, adds nine CHECKs and stores no address or name', () => {
      const fks = code.match(/FOREIGN KEY .*$/gm) ?? [];
      expect(fks).toHaveLength(3);
      for (const fk of fks) expect(fk).toMatch(/ON DELETE RESTRICT ON UPDATE RESTRICT;$/);
      expect(code.match(/ADD CONSTRAINT "[a-z_]+_chk"/g)).toHaveLength(9);
      expect(code).not.toMatch(/"[a-z_]*(email|recipient|name)[a-z_]*"/);
    });
  });

  describe('Maintenance Phase 2 outbox removal migration (approved 2026-12-25)', () => {
    const sql = readMigration(MP2_MIGRATION);
    const statements = sqlStatements(sql);

    it('exists and is followed only by the Maintenance Phase 3 additive migration', () => {
      expect(migrationFolders().slice(-2)).toEqual([MP2_MIGRATION, MP3_MIGRATION]);
    });

    it('drops exactly the outbox foreign key, table and enum, with RESTRICT and never CASCADE', () => {
      const drops = statements.filter((s) => /\bDROP\b/i.test(s));
      expect(drops.map((s) => `${s};`)).toEqual([...MP2_ALLOWED_DROPS]);
      expect(stripComments(sql)).not.toMatch(/\bCASCADE\b/i);
      expect(stripComments(sql)).not.toMatch(/stock_alerts"?\s*(DROP|RESTRICT)/i);
      const other = statements.filter((s) => !/^(BEGIN|COMMIT|SET LOCAL )/.test(s) && !/\bDROP\b/i.test(s));
      expect(other).toEqual([]);
    });
  });

  describe('Maintenance Phase 3 image management migration (approved 2026-12-25, decision D6)', () => {
    const sql = readMigration(MP3_MIGRATION);
    const statements = sqlStatements(sql);

    it('exists and sorts last', () => {
      expect(migrationFolders().at(-1)).toBe(MP3_MIGRATION);
    });

    it('is additive only: enums, three tables, four columns, indexes, constraints, the singleton row, one function, privileges', () => {
      const other = statements.filter(
        (s) =>
          !/^(BEGIN|COMMIT|SET LOCAL |CREATE TYPE "image_(kind|upload_status|bucket)" |CREATE TABLE "(image_uploads|image_cleanup|restaurant_settings)" |CREATE (UNIQUE )?INDEX "(image_uploads|image_cleanup)_|ALTER TABLE "(image_uploads|image_cleanup|restaurant_settings)" ADD CONSTRAINT )/.test(s) &&
          !/^ALTER TABLE "(users|menu_items)" ADD (COLUMN "(avatar_key|avatar_updated_at|image_key|image_updated_at)" [A-Z0-9()]+(, ADD COLUMN "(avatar_key|avatar_updated_at|image_key|image_updated_at)" [A-Z0-9()]+)*|CONSTRAINT "(users_avatar_key|menu_items_image_key)_format_chk" CHECK .*)$/.test(s) &&
          !(MP3_ALLOWED_PRIVILEGED as readonly string[]).includes(s) &&
          !MP3_FUNCTION.test(s),
      );
      expect(other).toEqual([]);
      expect(statements.filter((s) => s.startsWith('CREATE TYPE '))).toHaveLength(3);
      expect(statements.filter((s) => s.startsWith('CREATE TABLE '))).toHaveLength(3);
      expect(statements.filter((s) => MP3_FUNCTION.test(s))).toHaveLength(1);
      for (const allowed of MP3_ALLOWED_PRIVILEGED) expect(statements.filter((s) => s === allowed), allowed).toHaveLength(1);
      expect(stripComments(sql)).not.toMatch(/\b(DROP|TRUNCATE|CASCADE|ALTER\s+ROLE|CREATE\s+ROLE)\b/i);
    });

    it('grants nothing but EXECUTE on the purge function, and only to restaurant_app; revokes it from PUBLIC first', () => {
      const grants = statements.filter((s) => s.startsWith('GRANT '));
      expect(grants).toEqual(['GRANT EXECUTE ON FUNCTION "purge_image_records"() TO restaurant_app']);
      expect(statements.indexOf('REVOKE ALL ON FUNCTION "purge_image_records"() FROM PUBLIC')).toBeLessThan(
        statements.indexOf(grants[0] ?? ''),
      );
    });

    it('purge function is SECURITY DEFINER with a fixed search_path, takes no parameters and deletes only finished, old rows', () => {
      const fn = statements.find((s) => MP3_FUNCTION.test(s)) ?? '';
      expect(fn).toContain("status IN ('CONFIRMED', 'REJECTED', 'EXPIRED') AND completed_at < now() - interval '30 days'");
      expect(fn).toContain("done_at < now() - interval '30 days'");
      expect(fn.match(/LIMIT 1000/g)).toHaveLength(2);
      expect(fn.match(/DELETE FROM public\.image_(uploads|cleanup)/g)).toHaveLength(2);
      expect(fn).not.toMatch(/DELETE FROM (?!public\.image_(uploads|cleanup)\b)/);
    });

    it('stores object keys only: every key column is a bounded VARCHAR with a format CHECK, no bytea or URL column', () => {
      expect(stripComments(sql)).not.toMatch(/\bBYTEA\b|"[a-z_]*url[a-z_]*"/i);
      for (const name of [
        'users_avatar_key_format_chk',
        'menu_items_image_key_format_chk',
        'image_uploads_final_key_format_chk',
        'image_cleanup_object_key_format_chk',
        'restaurant_settings_logo_key_format_chk',
        'restaurant_settings_singleton_chk',
      ]) {
        expect(sql).toContain(`ADD CONSTRAINT "${name}"`);
      }
    });
  });

  describe('additive-column drift normalisation (negative tests)', () => {
    const base = [
      'CREATE TABLE "t" ( "id" UUID NOT NULL, "a" INTEGER NOT NULL, CONSTRAINT "t_pkey" PRIMARY KEY ("id") )',
    ];
    const fresh = (columns: string, extra: string[] = []) => [
      `CREATE TABLE "t" ( "id" UUID NOT NULL, "a" INTEGER NOT NULL, ${columns}, CONSTRAINT "t_pkey" PRIMARY KEY ("id") )`,
      ...extra,
    ];
    const folded = (alter: string, extra: string[] = []) => foldAdditiveColumns([...base, alter, ...extra]).sort();
    const target = fresh('"v" BIGINT NOT NULL DEFAULT 0', ['CREATE UNIQUE INDEX "t_v_key" ON "t"("v")']).sort();
    const alterV = 'ALTER TABLE "t" ADD COLUMN "v" BIGINT NOT NULL DEFAULT 0';
    const index = ['CREATE UNIQUE INDEX "t_v_key" ON "t"("v")'];

    it('matches when the additive column and index are exactly right', () => {
      expect(folded(alterV, index)).toEqual(target);
    });

    it.each([
      ['wrong column type', 'ALTER TABLE "t" ADD COLUMN "v" INTEGER NOT NULL DEFAULT 0', index],
      ['missing column', 'ALTER TABLE "t" ADD COLUMN "w" BIGINT NOT NULL DEFAULT 0', index],
      ['wrong default', 'ALTER TABLE "t" ADD COLUMN "v" BIGINT NOT NULL DEFAULT 1', index],
      ['nullability difference', 'ALTER TABLE "t" ADD COLUMN "v" BIGINT DEFAULT 0', index],
      ['missing index', alterV, []],
    ] as const)('still detects drift: %s', (_label, alter, extra) => {
      expect(folded(alter, [...extra])).not.toEqual(target);
    });

    it('never discards unrecognised or misplaced statements', () => {
      expect(() => foldAdditiveColumns([...base, 'ALTER TABLE "t" ADD COLUMN "v" BIGINT; DROP TABLE x'])).toThrow(/Unrecognised/);
      expect(() => foldAdditiveColumns(['ALTER TABLE "t" ADD COLUMN "v" BIGINT', ...base])).toThrow(/earlier CREATE TABLE/);
      const other = 'ALTER TABLE "t" ALTER COLUMN "a" TYPE BIGINT';
      expect(foldAdditiveColumns([...base, other])).toContain(other);
    });
  });

  // Requires PRISMA_SCHEMA_ENGINE_BINARY pointing to the verified engine: a missing, invalid or unsupported engine, or
  // a CLI that is not the approved patched package, fails this test before Prisma starts (no skip, no download).
  it(
    'Prisma-generated blocks of all migrations together match an offline diff of the current schema (no DB connection)',
    async () => {
      const fresh = await runOfflineDiff();
      // Each Prisma-generated statement must appear exactly once across the migrations (order-insensitive),
      // so drift in any migration - or a schema change without a migration - fails this test.
      const generated = withoutDroppedObjects(
        foldAdditiveColumns(
          migrationFolders()
            .map(readMigration)
            .filter((sql) => sql.includes(GENERATED_START))
            .flatMap((sql) => sqlStatements(generatedBlock(sql))),
        ),
        migrationFolders().flatMap((folder) => sqlStatements(readMigration(folder))),
      );
      expect(generated.sort()).toEqual(sqlStatements(fresh).sort());
    },
    60_000,
  );
});

describe('offline drift diff execution safeguards (SM-01 pattern; no Prisma process is started)', () => {
  const POLLUTED_PARENT: NodeJS.ProcessEnv = {
    Path: 'C:\\Windows',
    DATABASE_URL: 'postgresql://runtime-placeholder',
    MIGRATION_DATABASE_URL: 'postgresql://migration-placeholder',
    SHADOW_DATABASE_URL: 'postgresql://shadow-placeholder',
    SCHEMA_CHECK_DATABASE_URL: 'postgresql://schema-check-placeholder',
    PGHOST: 'placeholder-host',
    PGPASSWORD: 'placeholder',
    HTTP_PROXY: 'http://proxy.invalid',
    HTTPS_PROXY: 'http://proxy.invalid',
    https_proxy: 'http://proxy.invalid',
    PRISMA_ENGINES_MIRROR: 'http://mirror.invalid',
    PRISMA_QUERY_ENGINE_LIBRARY: 'C:\\evil\\query-engine.node',
    NODE_OPTIONS: '--require C:\\evil\\hook.js',
  };

  it('uses offline arguments only: the schema file, --from-empty and --script (no database, migrations or shadow source)', () => {
    const args = offlineDiffArgs('cli-entry');
    expect(args).toEqual([
      'cli-entry',
      'migrate',
      'diff',
      '--from-empty',
      '--to-schema',
      join(BACKEND_ROOT, 'prisma', 'schema.prisma'),
      '--script',
    ]);
    const flags = args.filter((arg) => arg.startsWith('--'));
    expect(flags).toEqual(['--from-empty', '--to-schema', '--script']);
  });

  it.each<[string, string | undefined]>([
    ['unset', undefined],
    ['empty', ''],
    ['relative', 'schema-engine.exe'],
  ])('fails closed before starting Prisma when PRISMA_SCHEMA_ENGINE_BINARY is %s', async (_label, value) => {
    await expect(runOfflineDiff({ ...POLLUTED_PARENT, PRISMA_SCHEMA_ENGINE_BINARY: value })).rejects.toThrow(
      /Schema engine verification failed/,
    );
  }, 30_000);

  it('fails closed before starting Prisma when the configured engine file does not exist', async () => {
    const missing = join(BACKEND_ROOT, 'node_modules', '.missing-schema-engine-for-test');
    expect(existsSync(missing)).toBe(false);
    await expect(runOfflineDiff({ ...POLLUTED_PARENT, PRISMA_SCHEMA_ENGINE_BINARY: missing })).rejects.toThrow(
      /Schema engine verification failed/,
    );
  }, 30_000);

  it('refuses an engine object that was not issued by verifySchemaEngine()', () => {
    const forged = Object.freeze({ path: 'C:\\evil\\schema-engine.exe' });
    expect(() => offlineDiffOptions(POLLUTED_PARENT, forged)).toThrow(/not verified/);
  });

  // Hard requirement shared with the drift test: PRISMA_SCHEMA_ENGINE_BINARY must point to the verified engine.
  it('passes only allowlisted variables and exactly the verified engine path to Prisma, without a shell', async () => {
    const engine = await verifySchemaEngine();
    const options = offlineDiffOptions(
      { ...POLLUTED_PARENT, PRISMA_SCHEMA_ENGINE_BINARY: 'C:\\evil\\schema-engine.exe' },
      engine,
    );
    expect(Object.keys(options.env ?? {}).sort()).toEqual(
      ['CHECKPOINT_DISABLE', 'NODE_ENV', 'NO_COLOR', 'PRISMA_HIDE_UPDATE_MESSAGE', 'PRISMA_SCHEMA_ENGINE_BINARY', 'Path'].sort(),
    );
    expect(options.env?.PRISMA_SCHEMA_ENGINE_BINARY).toBe(engine.path);
    expect(options.shell).toBe(false);
    expect(options.stdio).toEqual(['ignore', 'pipe', 'ignore']);
    expect(options.cwd).toBe(BACKEND_ROOT);
  }, 60_000);
});
