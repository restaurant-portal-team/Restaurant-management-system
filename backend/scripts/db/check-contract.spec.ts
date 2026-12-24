/**
 * OFFLINE verification that the reviewed schema contract (test/contracts/check-constraints.ts) is derived from
 * the approved migration files (no database connection).
 *
 * - Every contract `source` appears verbatim (whitespace-collapsed) as `ADD CONSTRAINT "<name>" CHECK (<source>)`
 *   in its `migration`, and that migration is the LAST one that adds the constraint.
 * - No later migration drops it, and no migration renames a constraint (would require a contract review).
 * - The set of CHECK constraints added by all migrations (minus dropped-and-not-re-added) equals the contract.
 * - APPLICATION_TABLES equals the tables created by the migrations and by `prisma migrate diff --from-empty`.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APPLICATION_TABLES, CHECK_CONSTRAINTS } from '../../test/contracts/check-constraints.ts';
import { BACKEND_ROOT } from './migration-env.ts';
import {
  childEnvironment,
  parseCreatedObjects,
  prismaEntryPoint,
  verifySchemaEngine,
} from './schema-check-prisma.ts';

const MIGRATIONS_DIR = join(BACKEND_ROOT, 'prisma', 'migrations');
const folders = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

/** Migration SQL without line comments, whitespace collapsed. */
const normalized = new Map(
  folders.map((folder) => [
    folder,
    readFileSync(join(MIGRATIONS_DIR, folder, 'migration.sql'), 'utf8')
      .split('\n')
      .map((line) => line.replace(/--.*$/, ''))
      .join('\n')
      .replace(/\s+/g, ' '),
  ]),
);

/** CHECK constraint names left in place after applying the migrations in order (adds minus drops). */
function liveCheckNames(sqls: string[]): string[] {
  const live = new Set<string>();
  for (const sql of sqls) {
    for (const m of sql.matchAll(/DROP CONSTRAINT "([a-z0-9_]+)"/g)) live.delete(m[1] ?? '');
    for (const m of sql.matchAll(/ADD CONSTRAINT "([a-z0-9_]+)" CHECK/g)) live.add(m[1] ?? '');
  }
  return [...live].sort();
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('reviewed CHECK constraint contract vs approved migrations (offline)', () => {
  it('lists unique constraint names', () => {
    const names = CHECK_CONSTRAINTS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toHaveLength(57);
  });

  it.each(CHECK_CONSTRAINTS.map((c) => [c.name, c] as const))(
    '%s: source is verbatim from its last-adding migration',
    (name, contract) => {
      const sql = normalized.get(contract.migration);
      expect(sql, 'migration folder exists').toBeDefined();
      const clause = new RegExp(`ADD CONSTRAINT "${escape(name)}" CHECK \\(${escape(contract.source)}\\)\\s*[,;]`);
      expect(clause.test(sql ?? ''), 'source appears verbatim').toBe(true);
      const tableOfClause = new RegExp(`ALTER TABLE "${contract.table}"[^;]*ADD CONSTRAINT "${escape(name)}"`);
      expect(tableOfClause.test(sql ?? ''), 'on the contract table').toBe(true);

      const adding = folders.filter((folder) => normalized.get(folder)?.includes(`ADD CONSTRAINT "${name}"`));
      expect(adding.at(-1)).toBe(contract.migration);
      const later = folders.filter((folder) => folder > contract.migration);
      for (const folder of later) expect(normalized.get(folder)).not.toContain(`DROP CONSTRAINT "${name}"`);
    },
  );

  it('covers every CHECK constraint the migrations leave in place, and no migration renames a constraint', () => {
    for (const folder of folders) expect(normalized.get(folder), folder).not.toMatch(/RENAME CONSTRAINT/i);
    expect(liveCheckNames(folders.map((f) => normalized.get(f) ?? ''))).toEqual(CHECK_CONSTRAINTS.map((c) => c.name).sort());
  });

  it('detects a CHECK constraint missing from the migrations (negative test)', () => {
    const withoutLast = folders.map((f) =>
      (normalized.get(f) ?? '').replace(/, ADD CONSTRAINT "inventory_movements_request_hash_format_chk" CHECK \(.*?\$'\)/, ''),
    );
    expect(liveCheckNames(withoutLast)).not.toEqual(CHECK_CONSTRAINTS.map((c) => c.name).sort());
    expect(liveCheckNames(withoutLast)).not.toContain('inventory_movements_request_hash_format_chk');
  });

  it('records canonical definitions in PostgreSQL deparse form', () => {
    for (const contract of CHECK_CONSTRAINTS) expect(contract.canonical, contract.name).toMatch(/^CHECK \(.+\)$/);
  });
});

describe('APPLICATION_TABLES (offline)', () => {
  it('equals the tables created by the approved migrations', () => {
    const created = folders.flatMap((folder) =>
      [...(normalized.get(folder) ?? '').matchAll(/CREATE TABLE "([a-z_]+)"/g)].map((m) => m[1] ?? ''),
    );
    expect(created.filter((t) => t !== '_prisma_migrations').sort()).toEqual([...APPLICATION_TABLES].sort());
  });

  // Requires PRISMA_SCHEMA_ENGINE_BINARY pointing to the verified engine: a missing, invalid or unsupported
  // engine fails this test (no skip, no cache copy, no download).
  it('equals the tables Prisma creates from schema.prisma (offline migrate diff --from-empty)', async () => {
    const engine = await verifySchemaEngine();
    const script = execFileSync(
      process.execPath,
      [
        prismaEntryPoint(),
        'migrate',
        'diff',
        '--from-empty',
        '--to-schema',
        join(BACKEND_ROOT, 'prisma', 'schema.prisma'),
        '--script',
      ],
      {
        cwd: BACKEND_ROOT,
        encoding: 'utf8',
        env: childEnvironment(process.env, engine),
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    expect(parseCreatedObjects(script).tables).toEqual([...APPLICATION_TABLES].sort());
  }, 120_000);
});
