/**
 * Maintenance Phase 5: offline tests of the privilege contract and its comparator (no database).
 *
 * A compliant snapshot is built from the contract itself; each negative test introduces exactly one kind of drift
 * and asserts the comparator reports it. The contract is also checked against schema.prisma (exact column names)
 * and against the Maintenance Phase 5 migration (every GRANT in the migration equals the contract).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APPLICATION_TABLES } from '../../test/contracts/check-constraints.ts';
import { BACKEND_ROOT } from './migration-env.ts';
import {
  COLUMN_PRIVILEGES,
  comparePrivileges,
  expectedOwnerDefaultAcl,
  FUNCTION_CONTRACT,
  MIGRATION_ROLE,
  ORDER_IMMUTABLE_COLUMNS,
  ORDER_LIFECYCLE_COLUMNS,
  PRISMA_HISTORY_TABLE,
  RUNTIME_ROLE,
  SEQUENCE_CONTRACT,
  TABLE_CONTRACT,
  type PrivilegeSnapshot,
  type RelationFacts,
} from './privilege-contract.ts';

const OWNER = MIGRATION_ROLE;
const APP = RUNTIME_ROLE;
const MP5_MIGRATION = join(
  BACKEND_ROOT,
  'prisma',
  'migrations',
  '20261225140000_mp5_privilege_hardening',
  'migration.sql',
);

/** Database column names per table, read from schema.prisma (@map / @@map). */
function schemaColumns(): Map<string, string[]> {
  const schema = readFileSync(
    join(BACKEND_ROOT, 'prisma', 'schema.prisma'),
    'utf8',
  ).replace(/\r/g, '');
  const tables = new Map<string, string[]>();
  for (const match of schema.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)) {
    const body = match[2] ?? '';
    const table = /@@map\("([^"]+)"\)/.exec(body)?.[1] ?? match[1] ?? '';
    const columns: string[] = [];
    for (const line of body.split('\n')) {
      const field = /^\s+(\w+)\s+(\w+)(\??|\[\])?(.*)$/.exec(line);
      if (!field || field[3] === '[]' || (field[4] ?? '').includes('@relation('))
        continue;
      const type = field[2] ?? '';
      if (
        /^[A-Z]/.test(type) &&
        ![
          'String',
          'Int',
          'BigInt',
          'Boolean',
          'DateTime',
          'Decimal',
          'Json',
          'Bytes',
        ].includes(type)
      ) {
        if (!schema.includes(`enum ${type} {`)) continue; // relation field
      }
      columns.push(
        /@map\("([^"]+)"\)/.exec(field[4] ?? '')?.[1] ?? field[1] ?? '',
      );
    }
    tables.set(table, columns);
  }
  return tables;
}

const COLUMNS = schemaColumns();

function relation(
  name: string,
  kind: string,
  table: readonly string[],
  columnGrants: Record<string, readonly string[]> = {},
): RelationFacts {
  const columns = COLUMNS.get(name) ?? ['id'];
  const runtimeColumns: RelationFacts['runtimeColumns'] = {};
  for (const privilege of COLUMN_PRIVILEGES) {
    const granted = table.includes(privilege)
      ? columns
      : (columnGrants[privilege] ?? []);
    if (granted.length > 0) runtimeColumns[privilege] = [...granted];
  }
  return {
    name,
    kind,
    owner: OWNER,
    columns: kind === 'S' ? [] : columns,
    acl: table.map((privilege) => ({ grantee: APP, privilege })),
    columnAcl: Object.entries(columnGrants).flatMap(([privilege, list]) =>
      list.map((column) => ({ column, grantee: APP, privilege })),
    ),
    runtimeEffective: [...table],
    publicEffective: [],
    runtimeColumns: kind === 'S' ? {} : runtimeColumns,
  };
}

/** A snapshot that matches the contract exactly (restaurant_dev after the Maintenance Phase 5 migration). */
function compliant(): PrivilegeSnapshot {
  return {
    relations: [
      ...Object.entries(TABLE_CONTRACT).map(([name, c]) =>
        relation(name, 'r', c.table, c.columns as Record<string, string[]>),
      ),
      ...Object.entries(SEQUENCE_CONTRACT).map(([name, privileges]) =>
        relation(name, 'S', privileges),
      ),
      relation(PRISMA_HISTORY_TABLE, 'r', []),
    ],
    functions: FUNCTION_CONTRACT.map((f) => ({
      schema: f.schema,
      name: f.name,
      args: f.args,
      owner: OWNER,
      securityDefiner: f.securityDefiner,
      config: [...f.config],
      acl: f.execute.map((grantee) => ({ grantee, privilege: 'EXECUTE' })),
      runtimeExecute: true,
      publicExecute: false,
    })),
    types: [{ name: 'order_status', owner: OWNER, builtinAcl: true }],
    schema: {
      owner: 'pg_database_owner',
      acl: [{ grantee: 'PUBLIC', privilege: 'USAGE' }],
      runtimeUsage: true,
      runtimeCreate: false,
      publicCreate: false,
    },
    database: {
      name: 'restaurant_dev',
      owner: OWNER,
      acl: [{ grantee: APP, privilege: 'CONNECT' }],
      runtimeConnect: true,
      runtimeCreate: false,
      runtimeTemporary: false,
    },
    defaultAcl: expectedOwnerDefaultAcl(OWNER),
    roles: [APP, OWNER].map((name) => ({
      name,
      superuser: false,
      createdb: false,
      createrole: false,
      bypassrls: false,
      replication: false,
    })),
    memberships: [],
  };
}

const PROVISIONED = { owner: OWNER, mode: 'provisioned' } as const;
const table = (s: PrivilegeSnapshot, name: string): RelationFacts => {
  const found = s.relations.find((r) => r.name === name);
  if (!found) throw new Error(name);
  return found;
};
/** Simulates GRANT <privilege> ON <name> TO restaurant_app (catalog and effective view). */
function grant(s: PrivilegeSnapshot, name: string, privilege: string): void {
  const r = table(s, name);
  r.acl.push({ grantee: APP, privilege });
  r.runtimeEffective.push(privilege);
  if ((COLUMN_PRIVILEGES as readonly string[]).includes(privilege)) {
    r.runtimeColumns[privilege as 'UPDATE'] = [...r.columns];
  }
}
/** Simulates REVOKE <privilege> ON <name> FROM restaurant_app. */
function revoke(s: PrivilegeSnapshot, name: string, privilege: string): void {
  const r = table(s, name);
  r.acl = r.acl.filter((e) => e.privilege !== privilege);
  r.runtimeEffective = r.runtimeEffective.filter((p) => p !== privilege);
  if ((COLUMN_PRIVILEGES as readonly string[]).includes(privilege)) {
    r.runtimeColumns = Object.fromEntries(
      Object.entries(r.runtimeColumns).filter(([key]) => key !== privilege),
    );
  }
}
const check = (
  s: PrivilegeSnapshot,
  options: Parameters<typeof comparePrivileges>[1] = PROVISIONED,
) => comparePrivileges(s, options).join('\n');

describe('privilege contract (Maintenance Phase 5)', () => {
  describe('contract content', () => {
    it('lists exactly the application tables, each with at least SELECT, and never TRUNCATE/REFERENCES/TRIGGER', () => {
      expect(Object.keys(TABLE_CONTRACT).sort()).toEqual(
        [...APPLICATION_TABLES].sort(),
      );
      for (const [name, c] of Object.entries(TABLE_CONTRACT)) {
        expect(c.table, name).toContain('SELECT');
        expect(
          c.table.filter((p) =>
            ['TRUNCATE', 'REFERENCES', 'TRIGGER'].includes(p),
          ),
          name,
        ).toEqual([]);
      }
    });

    it('keeps payments, inventory movements and order snapshots append-only and recipes replaceable', () => {
      for (const name of [
        'payments',
        'inventory_movements',
        'order_items',
        'order_ingredient_requirements',
      ]) {
        expect(TABLE_CONTRACT[name]).toEqual({ table: ['SELECT', 'INSERT'] });
      }
      expect(TABLE_CONTRACT.recipe_ingredients).toEqual({
        table: ['SELECT', 'INSERT', 'DELETE'],
      });
      for (const name of [
        'restaurant_tables',
        'ingredients',
        'menu_categories',
        'menu_items',
      ]) {
        expect(TABLE_CONTRACT[name]?.table, name).not.toContain('DELETE');
      }
    });

    it('lets the runtime role DELETE only recipe lines', () => {
      const deletable = Object.entries(TABLE_CONTRACT).filter(([, c]) =>
        c.table.includes('DELETE'),
      );
      expect(deletable.map(([name]) => name)).toEqual(['recipe_ingredients']);
    });

    it('orders: lifecycle and immutable columns are the exact database columns of schema.prisma (no wildcard)', () => {
      const columns = COLUMNS.get('orders') ?? [];
      expect(
        [...ORDER_LIFECYCLE_COLUMNS, ...ORDER_IMMUTABLE_COLUMNS].sort(),
      ).toEqual([...columns].sort());
      expect(TABLE_CONTRACT.orders).toEqual({
        table: ['SELECT', 'INSERT'],
        columns: { UPDATE: ORDER_LIFECYCLE_COLUMNS },
      });
      for (const immutable of [
        'subtotal',
        'tracking_token_hash',
        'order_number',
        'table_id',
        'created_at',
        'id',
      ]) {
        expect(ORDER_LIFECYCLE_COLUMNS as readonly string[]).not.toContain(
          immutable,
        );
      }
    });

    it('every order update in the services writes lifecycle columns only', () => {
      const field = new Map(
        readFileSync(join(BACKEND_ROOT, 'prisma', 'schema.prisma'), 'utf8')
          .replace(/\r/g, '')
          .replace(/^[\s\S]*?^model Order \{\n/m, '')
          .replace(/^\}[\s\S]*$/m, '')
          .split('\n')
          .map((line) => /^\s+(\w+)\s+\S+.*@map\("([^"]+)"\)/.exec(line))
          .filter((m): m is RegExpExecArray => m !== null)
          .map((m) => [m[1] ?? '', m[2] ?? '']),
      );
      field.set('status', 'status').set('version', 'version');
      const sources = [
        'billing/billing.service.ts',
        'kitchen/kitchen.service.ts',
        'orders/order-cancel.service.ts',
        'waiter/waiter.service.ts',
      ];
      let updates = 0;
      for (const source of sources) {
        const text = readFileSync(
          join(BACKEND_ROOT, 'src', source),
          'utf8',
        ).replace(/\r/g, '');
        for (const call of text.matchAll(
          /\.order\.updateMany\(\{[\s\S]*?data: \{([\s\S]*?)\}\s*,?\s*\}\)/g,
        )) {
          updates += 1;
          const keys = [...(call[1] ?? '').matchAll(/(\w+):/g)]
            .map((m) => m[1] ?? '')
            .filter((k) => k !== 'increment');
          for (const key of keys) {
            expect(
              ORDER_LIFECYCLE_COLUMNS as readonly string[],
              `${source}: ${key}`,
            ).toContain(field.get(key) ?? key);
          }
        }
      }
      expect(updates).toBe(5); // kitchen accept + ready, waiter serve, billing payment, order cancel
    });

    it('the Maintenance Phase 5 migration grants exactly the contract', () => {
      const sql = readFileSync(MP5_MIGRATION, 'utf8')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('--'))
        .join(' ');
      const granted = new Map<string, Set<string>>();
      const add = (key: string, privilege: string) =>
        granted.set(key, (granted.get(key) ?? new Set()).add(privilege));
      for (const m of sql.matchAll(
        /GRANT ([A-Z, ]+?)(?: \(([^)]*)\))? ON TABLE ((?:"\w+"(?:, )?)+) TO (\w+);/g,
      )) {
        expect(m[4]).toBe(APP);
        const privileges = (m[1] ?? '').split(', ');
        const tables = [...(m[3] ?? '').matchAll(/"(\w+)"/g)].map(
          (t) => t[1] ?? '',
        );
        const columns = m[2]
          ? [...m[2].matchAll(/"(\w+)"/g)].map((c) => c[1] ?? '')
          : null;
        for (const t of tables) {
          for (const p of privileges) {
            if (columns) for (const c of columns) add(`${t}.${c}`, p);
            else add(t, p);
          }
        }
      }
      for (const [name, c] of Object.entries(TABLE_CONTRACT)) {
        expect([...(granted.get(name) ?? [])].sort(), name).toEqual(
          [...c.table].sort(),
        );
        for (const [privilege, columns] of Object.entries(c.columns ?? {})) {
          for (const column of columns)
            expect(
              [...(granted.get(`${name}.${column}`) ?? [])],
              `${name}.${column}`,
            ).toEqual([privilege]);
        }
      }
      const expectedKeys = [
        ...Object.keys(TABLE_CONTRACT),
        ...ORDER_LIFECYCLE_COLUMNS.map((column) => `orders.${column}`),
      ];
      expect([...granted.keys()].sort()).toEqual(expectedKeys.sort());
      expect(sql).toContain(
        'GRANT USAGE, SELECT ON SEQUENCE "orders_order_number_seq" TO restaurant_app;',
      );
      expect(sql).toContain(
        'GRANT EXECUTE ON FUNCTION "purge_image_records"() TO restaurant_app;',
      );
      expect(sql.match(/\bGRANT\b/g)).toHaveLength(8);
    });
  });

  describe('column-level reset in the migration', () => {
    it('explicitly revokes ALL on every schema.prisma column of every application table and the history table', () => {
      const sql = readFileSync(MP5_MIGRATION, 'utf8');
      const revokes = new Map(
        [...sql.matchAll(/^REVOKE ALL \(([^)]*)\) ON TABLE "(\w+)" FROM restaurant_app, PUBLIC;$/gm)].map((m) => [
          m[2] ?? '',
          [...(m[1] ?? '').matchAll(/"(\w+)"/g)].map((c) => c[1] ?? ''),
        ]),
      );
      expect([...revokes.keys()].sort()).toEqual([...APPLICATION_TABLES, PRISMA_HISTORY_TABLE].sort());
      for (const table of APPLICATION_TABLES) {
        expect(revokes.get(table), table).toEqual(COLUMNS.get(table));
      }
      expect(revokes.get(PRISMA_HISTORY_TABLE)?.sort()).toEqual(
        ['applied_steps_count', 'checksum', 'finished_at', 'id', 'logs', 'migration_name', 'rolled_back_at', 'started_at'],
      );
      // Column resets come before the table-level resets, which come before every GRANT.
      const firstTableReset = sql.indexOf('REVOKE ALL ON TABLE');
      expect(sql.lastIndexOf('REVOKE ALL (')).toBeLessThan(firstTableReset);
      expect(firstTableReset).toBeLessThan(sql.indexOf('GRANT '));
    });
  });

  describe('comparator', () => {
    it('reports nothing for a database that matches the contract exactly', () => {
      expect(comparePrivileges(compliant(), PROVISIONED)).toEqual([]);
    });

    it('detects an unexpected table grant (DELETE on ingredients) in the catalog and the effective view', () => {
      const s = compliant();
      grant(s, 'ingredients', 'DELETE');
      expect(check(s)).toContain(
        'table ingredients: effective restaurant_app privileges: unexpected DELETE',
      );
      expect(check(s)).toContain(
        'table ingredients: ACL entries: unexpected restaurant_app:DELETE',
      );
    });

    it('detects a missing required grant (DELETE on recipe_ingredients, INSERT on payments)', () => {
      const s = compliant();
      revoke(s, 'recipe_ingredients', 'DELETE');
      revoke(s, 'payments', 'INSERT');
      expect(check(s)).toContain(
        'table recipe_ingredients: effective restaurant_app privileges: missing DELETE',
      );
      expect(check(s)).toContain(
        'table payments: ACL entries: missing restaurant_app:INSERT',
      );
    });

    it('detects UPDATE on payments, inventory movements and order snapshots and on recipe lines', () => {
      const s = compliant();
      for (const name of [
        'payments',
        'inventory_movements',
        'order_items',
        'order_ingredient_requirements',
        'recipe_ingredients',
      ]) {
        grant(s, name, 'UPDATE');
      }
      const out = check(s);
      for (const name of [
        'payments',
        'inventory_movements',
        'order_items',
        'order_ingredient_requirements',
        'recipe_ingredients',
      ]) {
        expect(out).toContain(
          `table ${name}: effective restaurant_app privileges: unexpected UPDATE`,
        );
        expect(out).toContain(
          `table ${name}: effective restaurant_app column UPDATE: unexpected`,
        );
      }
    });

    it('detects a table-level UPDATE on orders that bypasses the column restriction', () => {
      const s = compliant();
      grant(s, 'orders', 'UPDATE');
      const out = check(s);
      expect(out).toContain(
        'table orders: table-level UPDATE bypasses the column-level restriction',
      );
      expect(out).toContain(
        'table orders: effective restaurant_app column UPDATE: unexpected created_at,id,order_number,subtotal,table_id,tracking_token_hash',
      );
    });

    it('detects an extra or a missing column grant on orders', () => {
      const s = compliant();
      const orders = table(s, 'orders');
      orders.columnAcl.push({
        column: 'subtotal',
        grantee: APP,
        privilege: 'UPDATE',
      });
      orders.runtimeColumns.UPDATE = [
        ...(orders.runtimeColumns.UPDATE ?? []),
        'subtotal',
      ].filter((c) => c !== 'version');
      orders.columnAcl = orders.columnAcl.filter((e) => e.column !== 'version');
      const out = check(s);
      expect(out).toContain(
        'table orders: column ACL entries: missing version:restaurant_app:UPDATE',
      );
      expect(out).toContain(
        'table orders: column ACL entries: unexpected subtotal:restaurant_app:UPDATE',
      );
      expect(out).toContain(
        'table orders: effective restaurant_app column UPDATE: missing version',
      );
      expect(out).toContain(
        'table orders: effective restaurant_app column UPDATE: unexpected subtotal',
      );
    });

    it('detects a column grant on a table that should have none', () => {
      const s = compliant();
      table(s, 'payments').columnAcl.push({
        column: 'note',
        grantee: APP,
        privilege: 'UPDATE',
      });
      table(s, 'payments').runtimeColumns.UPDATE = ['note'];
      expect(check(s)).toContain(
        'table payments: column ACL entries: unexpected note:restaurant_app:UPDATE',
      );
    });

    it('detects PUBLIC grants on tables and sequences, and any runtime access to _prisma_migrations', () => {
      const s = compliant();
      table(s, 'users').publicEffective.push('SELECT');
      table(s, 'users').acl.push({ grantee: 'PUBLIC', privilege: 'SELECT' });
      table(s, 'orders_order_number_seq').publicEffective.push('USAGE');
      grant(s, PRISMA_HISTORY_TABLE, 'SELECT');
      const out = check(s);
      expect(out).toContain(
        'table users: effective PUBLIC privileges: unexpected SELECT',
      );
      expect(out).toContain(
        'table users: ACL entries: unexpected PUBLIC:SELECT',
      );
      expect(out).toContain(
        'sequence orders_order_number_seq: effective PUBLIC privileges: unexpected USAGE',
      );
      expect(out).toContain(
        'table _prisma_migrations: effective restaurant_app privileges: unexpected SELECT',
      );
    });

    it('detects sequence UPDATE, unexpected and missing relations', () => {
      const s = compliant();
      grant(s, 'orders_order_number_seq', 'UPDATE');
      s.relations.push(
        relation('audit_shadow', 'r', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']),
      );
      s.relations = s.relations.filter((r) => r.name !== 'stock_alerts');
      const out = check(s);
      expect(out).toContain(
        'sequence orders_order_number_seq: effective restaurant_app privileges: unexpected UPDATE',
      );
      expect(out).toContain(
        'relation audit_shadow (relkind r): not in the privilege contract',
      );
      expect(out).toContain('table stock_alerts: missing');
    });

    it('detects ownership drift on tables, sequences, functions, types and the database', () => {
      const s = compliant();
      table(s, 'payments').owner = APP;
      table(s, 'orders_order_number_seq').owner = 'postgres';
      const fn = s.functions[0];
      if (fn) fn.owner = 'postgres';
      s.types[0] = { name: 'order_status', owner: APP, builtinAcl: false };
      s.database.owner = 'postgres';
      const out = check(s);
      expect(out).toContain(
        'table payments: owner restaurant_app, expected restaurant_migrator',
      );
      expect(out).toContain('sequence orders_order_number_seq: owner postgres');
      expect(out).toContain(
        'function public.purge_image_records(): owner postgres',
      );
      expect(out).toContain('type order_status: owner restaurant_app');
      expect(out).toContain(
        'type order_status: ACL differs from the PostgreSQL built-in default',
      );
      expect(out).toContain('database restaurant_dev: owner postgres');
    });

    it('detects drift of the approved SECURITY DEFINER function and any other SECURITY DEFINER or PUBLIC function', () => {
      const s = compliant();
      const purge = s.functions[0];
      if (!purge) throw new Error('no function');
      purge.config = ['search_path=public'];
      purge.acl.push({ grantee: 'PUBLIC', privilege: 'EXECUTE' });
      purge.publicExecute = true;
      s.functions.push({
        schema: 'public',
        name: 'grant_me',
        args: '',
        owner: OWNER,
        securityDefiner: true,
        config: [],
        acl: [{ grantee: 'PUBLIC', privilege: 'EXECUTE' }],
        runtimeExecute: true,
        publicExecute: true,
      });
      const out = check(s);
      expect(out).toContain(
        'function public.purge_image_records(): configuration: missing search_path=pg_catalog, public',
      );
      expect(out).toContain(
        'function public.purge_image_records(): ACL entries: unexpected PUBLIC:EXECUTE',
      );
      expect(out).toContain(
        'function public.purge_image_records(): executable by PUBLIC',
      );
      expect(out).toContain(
        'function public.grant_me(): not in the privilege contract (SECURITY DEFINER)',
      );
      expect(out).toContain('function public.grant_me(): executable by PUBLIC');
    });

    it('detects the purge function losing SECURITY DEFINER or its runtime EXECUTE', () => {
      const s = compliant();
      const purge = s.functions[0];
      if (!purge) throw new Error('no function');
      purge.securityDefiner = false;
      purge.runtimeExecute = false;
      purge.acl = [];
      const out = check(s);
      expect(out).toContain('SECURITY DEFINER false, expected true');
      expect(out).toContain('ACL entries: missing restaurant_app:EXECUTE');
      expect(out).toContain('effective EXECUTE for restaurant_app is false');
    });

    it('detects default-privilege drift: the pre-Maintenance-Phase-5 grants, a missing function entry, foreign defaults', () => {
      const s = compliant();
      s.defaultAcl = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'].map(
        (privilege) => ({
          role: OWNER,
          schema: 'public',
          objtype: 'r',
          grantee: APP,
          privilege,
        }),
      );
      s.defaultAcl.push({
        role: 'postgres',
        schema: 'public',
        objtype: 'S',
        grantee: APP,
        privilege: 'USAGE',
      });
      const out = check(s);
      expect(out).toContain(
        'default privileges of restaurant_migrator: missing restaurant_migrator/*/f/restaurant_migrator:EXECUTE',
      );
      expect(out).toContain(
        'default privileges of restaurant_migrator: unexpected restaurant_migrator/public/r/restaurant_app:DELETE,restaurant_migrator/public/r/restaurant_app:INSERT',
      );
      expect(out).toContain(
        'default privileges of other roles for the runtime role or PUBLIC: unexpected postgres/public/S/restaurant_app:USAGE',
      );
    });

    it('detects grant-option drift on tables, columns, functions and default privileges', () => {
      const s = compliant();
      table(s, 'payments').acl = table(s, 'payments').acl.map((e) =>
        e.privilege === 'INSERT' ? { ...e, privilege: 'INSERT WITH GRANT OPTION' } : e,
      );
      table(s, 'orders').columnAcl = table(s, 'orders').columnAcl.map((e) =>
        e.column === 'status' ? { ...e, privilege: 'UPDATE WITH GRANT OPTION' } : e,
      );
      const purge = s.functions[0];
      if (purge) purge.acl = [{ grantee: APP, privilege: 'EXECUTE WITH GRANT OPTION' }];
      s.defaultAcl = [{ ...expectedOwnerDefaultAcl(OWNER)[0], privilege: 'EXECUTE WITH GRANT OPTION' } as PrivilegeSnapshot['defaultAcl'][number]];
      const out = check(s);
      expect(out).toContain('table payments: ACL entries: missing restaurant_app:INSERT');
      expect(out).toContain('table payments: ACL entries: unexpected restaurant_app:INSERT WITH GRANT OPTION');
      expect(out).toContain('table orders: column ACL entries: unexpected status:restaurant_app:UPDATE WITH GRANT OPTION');
      expect(out).toContain('function public.purge_image_records(): ACL entries: unexpected restaurant_app:EXECUTE WITH GRANT OPTION');
      expect(out).toContain('restaurant_migrator/*/f/restaurant_migrator:EXECUTE WITH GRANT OPTION');
    });

    it('detects role attributes and memberships of either role (inheritance)', () => {
      const s = compliant();
      const app = s.roles.find((r) => r.name === APP);
      if (app) app.bypassrls = true;
      s.memberships.push(
        { role: 'pg_read_all_data', member: APP },
        { role: OWNER, member: APP },
      );
      s.roles = s.roles.filter((r) => r.name !== OWNER);
      const out = check(s);
      expect(out).toContain('role restaurant_app: has BYPASSRLS');
      expect(out).toContain('role restaurant_migrator: missing');
      expect(out).toContain(
        'role memberships: unexpected restaurant_app in pg_read_all_data,restaurant_app in restaurant_migrator',
      );
    });

    it('accepts only the provisioned schema grants (runtime USAGE, owner USAGE/CREATE) and flags grant options', () => {
      const s = compliant();
      s.schema.acl.push(
        { grantee: APP, privilege: 'USAGE' },
        { grantee: OWNER, privilege: 'USAGE' },
        { grantee: OWNER, privilege: 'CREATE' },
      );
      expect(check(s)).toBe('');
      s.schema.acl.push({ grantee: APP, privilege: 'USAGE WITH GRANT OPTION' }, { grantee: 'postgres_ro', privilege: 'USAGE' });
      const out = check(s);
      expect(out).toContain('schema public: ACL entries: unexpected postgres_ro:USAGE,restaurant_app:USAGE WITH GRANT OPTION');
    });

    it('detects schema CREATE, database CREATE/TEMPORARY and unexpected database or schema ACL entries', () => {
      const s = compliant();
      s.schema.runtimeCreate = true;
      s.schema.publicCreate = true;
      s.schema.acl.push({ grantee: APP, privilege: 'CREATE' });
      s.database.runtimeCreate = true;
      s.database.runtimeTemporary = true;
      s.database.acl.push({ grantee: 'PUBLIC', privilege: 'TEMPORARY' });
      const out = check(s);
      expect(out).toContain('schema public: restaurant_app has CREATE');
      expect(out).toContain('schema public: PUBLIC has CREATE');
      expect(out).toContain(
        'schema public: ACL entries: unexpected restaurant_app:CREATE',
      );
      expect(out).toContain(
        'database restaurant_dev: restaurant_app has CREATE',
      );
      expect(out).toContain(
        'database restaurant_dev: restaurant_app has TEMPORARY',
      );
      expect(out).toContain(
        'database restaurant_dev: ACL entries: unexpected PUBLIC:TEMPORARY',
      );
    });

    it('migration-only mode (fresh schema-check database): compares objects created by migrations, not provisioning', () => {
      const s = compliant();
      const owner = 'restaurant_schema_checker';
      for (const r of s.relations) r.owner = owner;
      for (const f of s.functions) f.owner = owner;
      for (const t of s.types) t.owner = owner;
      s.defaultAcl = expectedOwnerDefaultAcl(owner);
      s.roles.push({
        ...s.roles[0],
        name: owner,
      } as PrivilegeSnapshot['roles'][number]);
      s.schema = {
        owner,
        acl: [],
        runtimeUsage: false,
        runtimeCreate: false,
        publicCreate: false,
      };
      s.database = {
        name: 'restaurant_schema_check',
        owner,
        acl: [],
        runtimeConnect: false,
        runtimeCreate: false,
        runtimeTemporary: false,
      };
      expect(comparePrivileges(s, { owner, mode: 'migration-only' })).toEqual(
        [],
      );
      // The same facts fail the provisioned checks (no CONNECT, wrong schema owner) ...
      expect(comparePrivileges(s, { owner, mode: 'provisioned' })).not.toEqual(
        [],
      );
      // ... and privilege drift is still caught in migration-only mode.
      grant(s, 'payments', 'UPDATE');
      expect(
        comparePrivileges(s, { owner, mode: 'migration-only' }).join('\n'),
      ).toContain(
        'table payments: effective restaurant_app privileges: unexpected UPDATE',
      );
    });
  });
});
