/**
 * Maintenance Phase 5: reads the catalog facts the privilege contract compares (privilege-contract.ts).
 *
 * SELECT-only: catalog views and has_*_privilege functions; the caller runs it inside a READ ONLY transaction.
 * Every query is static text with bound parameters; no identifier is interpolated. A grantable ACL entry is reported
 * as "<PRIVILEGE> WITH GRANT OPTION", which the contract never expects (grant-option drift).
 */
import type pg from 'pg';
import { withClient } from './identity.ts';
import {
  COLUMN_PRIVILEGES,
  SEQUENCE_PRIVILEGES,
  TABLE_PRIVILEGES,
  type AclEntry,
  type ColumnPrivilege,
  type PrivilegeSnapshot,
  type RelationFacts,
} from './privilege-contract.ts';

type Queryable = Pick<pg.Client, 'query'>;

const GRANTEE = `CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END`;
const SYSTEM_SCHEMAS = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'`;

const RELATIONS_SQL = `
  SELECT c.oid::int8 AS oid, c.relname::text AS name, c.relkind::text AS kind, pg_get_userbyid(c.relowner)::text AS owner,
         COALESCE(ARRAY(SELECT a.attname::text FROM pg_attribute a
                         WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum), '{}') AS columns
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
   ORDER BY c.relname`;

const RELATION_ACL_SQL = `
  SELECT c.relname::text AS relation, ${GRANTEE}::text AS grantee, (x.privilege_type || CASE WHEN x.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END)::text AS privilege
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   CROSS JOIN LATERAL aclexplode(c.relacl) x
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND x.grantee <> c.relowner`;

const COLUMN_ACL_SQL = `
  SELECT c.relname::text AS relation, a.attname::text AS "column", ${GRANTEE}::text AS grantee,
         (x.privilege_type || CASE WHEN x.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END)::text AS privilege
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
   CROSS JOIN LATERAL aclexplode(a.attacl) x
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND x.grantee <> c.relowner`;

/** Effective table privileges of the runtime role and of PUBLIC ('public' is accepted by has_table_privilege). */
const EFFECTIVE_TABLE_SQL = `
  SELECT c.relname::text AS relation, p.privilege,
         has_table_privilege($1::name, c.oid, p.privilege) AS runtime,
         has_table_privilege('public', c.oid, p.privilege) AS public
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   CROSS JOIN unnest($2::text[]) AS p(privilege)
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`;

const EFFECTIVE_SEQUENCE_SQL = `
  SELECT c.relname::text AS relation, p.privilege,
         has_sequence_privilege($1::name, c.oid, p.privilege) AS runtime,
         has_sequence_privilege('public', c.oid, p.privilege) AS public
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   CROSS JOIN unnest($2::text[]) AS p(privilege)
   WHERE n.nspname = 'public' AND c.relkind = 'S'`;

const EFFECTIVE_COLUMN_SQL = `
  SELECT c.relname::text AS relation, a.attname::text AS "column", p.privilege
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
   CROSS JOIN unnest($2::text[]) AS p(privilege)
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
     AND has_column_privilege($1::name, c.oid, a.attnum, p.privilege)`;

/** Functions and procedures outside the system schemas; a NULL proacl is expanded to the built-in default. */
const FUNCTIONS_SQL = `
  SELECT n.nspname::text AS schema, p.proname::text AS name,
         pg_get_function_identity_arguments(p.oid)::text AS args, pg_get_userbyid(p.proowner)::text AS owner,
         p.prosecdef AS "securityDefiner", COALESCE(p.proconfig, '{}')::text[] AS config,
         COALESCE(ARRAY(SELECT ${GRANTEE} || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
                          FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
                         WHERE x.grantee <> p.proowner), '{}')::text[] AS acl,
         has_function_privilege($1::name, p.oid, 'EXECUTE') AS "runtimeExecute",
         has_function_privilege('public', p.oid, 'EXECUTE') AS "publicExecute"
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE ${SYSTEM_SCHEMAS}
   ORDER BY 1, 2, 3`;

/** Application enums and domains (array and table row types excluded). */
const TYPES_SQL = `
  SELECT t.typname::text AS name, pg_get_userbyid(t.typowner)::text AS owner, t.typacl IS NULL AS "builtinAcl"
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
   WHERE n.nspname = 'public' AND t.typtype IN ('e', 'd', 'r', 'm') AND t.typcategory <> 'A'
   ORDER BY 1`;

const SCHEMA_SQL = `
  SELECT pg_get_userbyid(n.nspowner)::text AS owner,
         COALESCE(ARRAY(SELECT ${GRANTEE} || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
                          FROM aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) x
                         WHERE x.grantee <> n.nspowner), '{}')::text[] AS acl,
         has_schema_privilege($1::name, n.oid, 'USAGE') AS "runtimeUsage",
         has_schema_privilege($1::name, n.oid, 'CREATE') AS "runtimeCreate",
         has_schema_privilege('public', n.oid, 'CREATE') AS "publicCreate"
    FROM pg_namespace n WHERE n.nspname = 'public'`;

const DATABASE_SQL = `
  SELECT d.datname::text AS name, pg_get_userbyid(d.datdba)::text AS owner,
         COALESCE(ARRAY(SELECT ${GRANTEE} || ':' || x.privilege_type || CASE WHEN x.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
                          FROM aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) x
                         WHERE x.grantee <> d.datdba), '{}')::text[] AS acl,
         has_database_privilege($1::name, d.oid, 'CONNECT') AS "runtimeConnect",
         has_database_privilege($1::name, d.oid, 'CREATE') AS "runtimeCreate",
         has_database_privilege($1::name, d.oid, 'TEMPORARY') AS "runtimeTemporary"
    FROM pg_database d WHERE d.datname = current_database()`;

const DEFAULT_ACL_SQL = `
  SELECT pg_get_userbyid(d.defaclrole)::text AS role, n.nspname::text AS schema, d.defaclobjtype::text AS objtype,
         ${GRANTEE}::text AS grantee, (x.privilege_type || CASE WHEN x.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END)::text AS privilege
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
   CROSS JOIN LATERAL aclexplode(d.defaclacl) x
   ORDER BY 1, 2, 3, 4, 5`;

const ROLES_SQL = `
  SELECT rolname::text AS name, rolsuper AS superuser, rolcreatedb AS createdb, rolcreaterole AS createrole,
         rolbypassrls AS bypassrls, rolreplication AS replication
    FROM pg_roles WHERE rolname = ANY($1::name[])`;

const MEMBERSHIPS_SQL = `
  SELECT pg_get_userbyid(m.roleid)::text AS role, pg_get_userbyid(m.member)::text AS member
    FROM pg_auth_members m
   WHERE pg_get_userbyid(m.roleid) = ANY($1::name[]) OR pg_get_userbyid(m.member) = ANY($1::name[])`;

const splitAcl = (values: string[]): AclEntry[] =>
  values.map((value) => {
    const at = value.lastIndexOf(':');
    return { grantee: value.slice(0, at), privilege: value.slice(at + 1) };
  });

function single<T>(rows: T[], what: string): T {
  const row = rows[0];
  if (rows.length !== 1 || !row)
    throw new Error(
      `Privilege snapshot: expected one ${what} row, got ${String(rows.length)}`,
    );
  return row;
}

/** Reads the snapshot for `runtime` (restaurant_app) and the role whose objects are checked (`owner`). */
export async function readPrivilegeSnapshot(
  client: Queryable,
  runtime: string,
  owner: string,
): Promise<PrivilegeSnapshot> {
  const relationsResult = await client.query<{
    name: string;
    kind: string;
    owner: string;
    columns: string[];
  }>(RELATIONS_SQL);
  const relations = new Map<string, RelationFacts>();
  for (const row of relationsResult.rows) {
    relations.set(row.name, {
      name: row.name,
      kind: row.kind,
      owner: row.owner,
      columns: row.columns,
      acl: [],
      columnAcl: [],
      runtimeEffective: [],
      publicEffective: [],
      runtimeColumns: {},
    });
  }
  const get = (name: string): RelationFacts => {
    const relation = relations.get(name);
    if (!relation)
      throw new Error('Privilege snapshot: catalog changed during the read');
    return relation;
  };

  for (const row of (
    await client.query<{ relation: string } & AclEntry>(RELATION_ACL_SQL)
  ).rows) {
    get(row.relation).acl.push({
      grantee: row.grantee,
      privilege: row.privilege,
    });
  }
  for (const row of (
    await client.query<{ relation: string; column: string } & AclEntry>(
      COLUMN_ACL_SQL,
    )
  ).rows) {
    get(row.relation).columnAcl.push({
      column: row.column,
      grantee: row.grantee,
      privilege: row.privilege,
    });
  }
  interface Effective {
    relation: string;
    privilege: string;
    runtime: boolean;
    public: boolean;
  }
  const effective = [
    ...(
      await client.query<Effective>(EFFECTIVE_TABLE_SQL, [
        runtime,
        [...TABLE_PRIVILEGES],
      ])
    ).rows,
    ...(
      await client.query<Effective>(EFFECTIVE_SEQUENCE_SQL, [
        runtime,
        [...SEQUENCE_PRIVILEGES],
      ])
    ).rows,
  ];
  for (const row of effective) {
    if (row.runtime) get(row.relation).runtimeEffective.push(row.privilege);
    if (row.public) get(row.relation).publicEffective.push(row.privilege);
  }
  const columns = await client.query<{
    relation: string;
    column: string;
    privilege: ColumnPrivilege;
  }>(EFFECTIVE_COLUMN_SQL, [runtime, [...COLUMN_PRIVILEGES]]);
  for (const row of columns.rows) {
    const facts = get(row.relation).runtimeColumns;
    (facts[row.privilege] ??= []).push(row.column);
  }

  const functions = (
    await client.query<
      Omit<PrivilegeSnapshot['functions'][number], 'acl'> & { acl: string[] }
    >(FUNCTIONS_SQL, [runtime])
  ).rows.map((row) => ({ ...row, acl: splitAcl(row.acl) }));
  const types = (
    await client.query<PrivilegeSnapshot['types'][number]>(TYPES_SQL)
  ).rows;
  const schemaRow = single(
    (
      await client.query<
        Omit<PrivilegeSnapshot['schema'], 'acl'> & { acl: string[] }
      >(SCHEMA_SQL, [runtime])
    ).rows,
    'schema',
  );
  const databaseRow = single(
    (
      await client.query<
        Omit<PrivilegeSnapshot['database'], 'acl'> & { acl: string[] }
      >(DATABASE_SQL, [runtime])
    ).rows,
    'database',
  );
  const defaultAcl = (
    await client.query<PrivilegeSnapshot['defaultAcl'][number]>(DEFAULT_ACL_SQL)
  ).rows;
  const roles = (
    await client.query<PrivilegeSnapshot['roles'][number]>(ROLES_SQL, [
      [runtime, owner],
    ])
  ).rows;
  const memberships = (
    await client.query<PrivilegeSnapshot['memberships'][number]>(
      MEMBERSHIPS_SQL,
      [[runtime, owner]],
    )
  ).rows;

  return {
    relations: [...relations.values()],
    functions,
    types,
    schema: { ...schemaRow, acl: splitAcl(schemaRow.acl) },
    database: { ...databaseRow, acl: splitAcl(databaseRow.acl) },
    defaultAcl,
    roles,
    memberships,
  };
}

/**
 * Connects with `url`, verifies `current_user = session_user = runtime` and `current_database() = expectedDatabase`,
 * and reads the snapshot inside BEGIN READ ONLY ... ROLLBACK. Nothing is written.
 */
export async function readSnapshotReadOnly(
  url: string,
  runtime: string,
  owner: string,
  expectedDatabase: string,
): Promise<PrivilegeSnapshot> {
  return withClient(url, async (client) => {
    await client.query('BEGIN READ ONLY');
    try {
      const identity = single(
        (
          await client.query<{
            role: string;
            session: string;
            db: string;
            ro: string;
          }>(
            `SELECT current_user::text AS role, session_user::text AS session, current_database()::text AS db,
                    current_setting('transaction_read_only') AS ro`,
          )
        ).rows,
        'identity',
      );
      if (
        identity.role !== runtime ||
        identity.session !== runtime ||
        identity.db !== expectedDatabase ||
        identity.ro !== 'on'
      ) {
        throw new Error(
          'Privilege snapshot: refusing to read (connection identity or read-only mode differs)',
        );
      }
      return await readPrivilegeSnapshot(client, runtime, owner);
    } finally {
      await client.query('ROLLBACK');
    }
  });
}
