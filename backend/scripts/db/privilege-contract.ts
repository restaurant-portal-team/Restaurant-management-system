/**
 * Maintenance Phase 5 (human-approved 2026-12-25, Gate 2 decisions D1-D8): the single authoritative contract of the
 * runtime role's database privileges, plus a pure comparator.
 *
 * The comparator works on a catalog snapshot (privilege-snapshot.ts) and returns one line per difference; an empty
 * list means the database matches the contract exactly. It reports names, privilege keywords and booleans only.
 *
 * Built-in versus application privileges:
 *   - Owners' own privileges are implicit and ignored (the owner itself is checked separately).
 *   - Enum types keep PostgreSQL's built-in ACL (PUBLIC USAGE, typacl NULL); the runtime role needs it.
 *   - Schema public keeps PostgreSQL's built-in PUBLIC USAGE only in human-provisioned databases (PG 15+ template).
 *   - Everything else granted to PUBLIC or to the runtime role must be listed here.
 *
 * Scope: these controls restrict restaurant_app only. Owners, the migration role and superusers are not limited by
 * them, and the contract makes no claim about them beyond the attributes checked in `compareRoles`.
 */

export const RUNTIME_ROLE = 'restaurant_app';
export const MIGRATION_ROLE = 'restaurant_migrator';
export const PRISMA_HISTORY_TABLE = '_prisma_migrations';

export const TABLE_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
] as const;
export type TablePrivilege = (typeof TABLE_PRIVILEGES)[number];
export const COLUMN_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'REFERENCES',
] as const;
export type ColumnPrivilege = (typeof COLUMN_PRIVILEGES)[number];

export interface TableContract {
  /** Table-level privileges of the runtime role (exact). */
  table: readonly TablePrivilege[];
  /** Column-level privileges of the runtime role (exact), for privileges not granted at table level. */
  columns?: Partial<Record<ColumnPrivilege, readonly string[]>>;
}

/** The order lifecycle columns the runtime role may update (D2): status, actors, timestamps, version. */
export const ORDER_LIFECYCLE_COLUMNS = [
  'status',
  'payment_status',
  'accepted_by_id',
  'accepted_at',
  'ready_by_id',
  'ready_at',
  'served_by_id',
  'served_at',
  'cancelled_by_id',
  'cancelled_at',
  'cancel_reason',
  'inventory_deducted_at',
  'version',
  'updated_at',
] as const;

/** Order columns that the runtime role can never change after insert. */
export const ORDER_IMMUTABLE_COLUMNS = [
  'id',
  'order_number',
  'table_id',
  'tracking_token_hash',
  'subtotal',
  'created_at',
] as const;

const LIFECYCLE: readonly TablePrivilege[] = ['SELECT', 'INSERT', 'UPDATE'];
const APPEND_ONLY: readonly TablePrivilege[] = ['SELECT', 'INSERT'];

/** Every application table and its exact runtime privileges. */
export const TABLE_CONTRACT: Readonly<Record<string, TableContract>> = {
  users: { table: LIFECYCLE },
  staff_setup_tokens: { table: LIFECYCLE },
  staff_sessions: { table: LIFECYCLE },
  stock_alerts: { table: LIFECYCLE },
  image_uploads: { table: LIFECYCLE },
  image_cleanup: { table: LIFECYCLE },
  restaurant_tables: { table: LIFECYCLE },
  ingredients: { table: LIFECYCLE },
  menu_categories: { table: LIFECYCLE },
  menu_items: { table: LIFECYCLE },
  restaurant_settings: { table: ['SELECT', 'UPDATE'] },
  recipe_ingredients: { table: ['SELECT', 'INSERT', 'DELETE'] },
  payments: { table: APPEND_ONLY },
  inventory_movements: { table: APPEND_ONLY },
  order_items: { table: APPEND_ONLY },
  order_ingredient_requirements: { table: APPEND_ONLY },
  orders: { table: APPEND_ONLY, columns: { UPDATE: ORDER_LIFECYCLE_COLUMNS } },
};

export const SEQUENCE_PRIVILEGES = ['SELECT', 'USAGE', 'UPDATE'] as const;
export const SEQUENCE_CONTRACT: Readonly<Record<string, readonly string[]>> = {
  orders_order_number_seq: ['SELECT', 'USAGE'],
};

export interface FunctionContract {
  schema: string;
  name: string;
  /** pg_get_function_identity_arguments */
  args: string;
  securityDefiner: boolean;
  /** pg_proc.proconfig entries, exact */
  config: readonly string[];
  /** Non-owner roles with EXECUTE; never PUBLIC. */
  execute: readonly string[];
}

export const FUNCTION_CONTRACT: readonly FunctionContract[] = [
  {
    schema: 'public',
    name: 'purge_image_records',
    args: '',
    securityDefiner: true,
    config: ['search_path=pg_catalog, public'],
    execute: [RUNTIME_ROLE],
  },
];

/**
 * Default privileges of the object owner after Maintenance Phase 5 (D4): no schema-specific entry, and one global
 * function entry that keeps EXECUTE for the owner only (PUBLIC EXECUTE removed). Tables and sequences fall back to
 * PostgreSQL's built-in default (owner only), so restaurant_app receives nothing automatically.
 */
export function expectedOwnerDefaultAcl(owner: string): DefaultAclEntry[] {
  return [
    {
      role: owner,
      schema: null,
      objtype: 'f',
      grantee: owner,
      privilege: 'EXECUTE',
    },
  ];
}

// ----- snapshot shape (filled by privilege-snapshot.ts or by unit tests) -----

export interface AclEntry {
  grantee: string; // role name, or 'PUBLIC'
  privilege: string;
}

export interface RelationFacts {
  name: string;
  /** pg_class.relkind */
  kind: string;
  owner: string;
  columns: string[];
  /** Explicit non-owner ACL entries (relacl). */
  acl: AclEntry[];
  /** Explicit column ACL entries (attacl). */
  columnAcl: (AclEntry & { column: string })[];
  /** Effective privileges (has_table_privilege / has_sequence_privilege) that are true. */
  runtimeEffective: string[];
  publicEffective: string[];
  /** Effective column privileges of the runtime role (has_column_privilege), per privilege. */
  runtimeColumns: Partial<Record<ColumnPrivilege, string[]>>;
}

export interface FunctionFacts {
  schema: string;
  name: string;
  args: string;
  owner: string;
  securityDefiner: boolean;
  config: string[];
  /** Non-owner ACL entries with the built-in default expanded (NULL proacl = PUBLIC EXECUTE). */
  acl: AclEntry[];
  runtimeExecute: boolean;
  publicExecute: boolean;
}

export interface TypeFacts {
  name: string;
  owner: string;
  /** typacl IS NULL (built-in: owner and PUBLIC USAGE). */
  builtinAcl: boolean;
}

export interface DefaultAclEntry {
  role: string;
  /** null = global (all schemas) */
  schema: string | null;
  /** r tables, S sequences, f functions, T types, n schemas */
  objtype: string;
  grantee: string;
  privilege: string;
}

export interface RoleFacts {
  name: string;
  superuser: boolean;
  createdb: boolean;
  createrole: boolean;
  bypassrls: boolean;
  replication: boolean;
}

export interface PrivilegeSnapshot {
  relations: RelationFacts[];
  functions: FunctionFacts[];
  types: TypeFacts[];
  schema: {
    owner: string;
    acl: AclEntry[];
    runtimeUsage: boolean;
    runtimeCreate: boolean;
    publicCreate: boolean;
  };
  database: {
    name: string;
    owner: string;
    acl: AclEntry[];
    runtimeConnect: boolean;
    runtimeCreate: boolean;
    runtimeTemporary: boolean;
  };
  defaultAcl: DefaultAclEntry[];
  roles: RoleFacts[];
  memberships: { role: string; member: string }[];
}

export interface CompareOptions {
  /** Expected owner of every application object (restaurant_migrator; the schema-check role in a fresh check). */
  owner: string;
  runtime?: string;
  /**
   * provisioned: a human-provisioned database (restaurant_dev, restaurant_test): schema, database-level and
   * role facts are checked too. migration-only: a disposable schema-check database where only what the migration
   * chain creates is compared (plus the no-CREATE rules on the schema).
   */
  mode: 'provisioned' | 'migration-only';
}

// ----- comparator -----

const sorted = (values: Iterable<string>): string[] =>
  [...new Set(values)].sort();

function diffSets(
  label: string,
  expected: Iterable<string>,
  actual: Iterable<string>,
  out: string[],
): void {
  const want = new Set(expected);
  const have = new Set(actual);
  const missing = sorted([...want].filter((v) => !have.has(v)));
  const unexpected = sorted([...have].filter((v) => !want.has(v)));
  if (missing.length > 0) out.push(`${label}: missing ${missing.join(',')}`);
  if (unexpected.length > 0)
    out.push(`${label}: unexpected ${unexpected.join(',')}`);
}

const aclKey = (entry: AclEntry): string =>
  `${entry.grantee}:${entry.privilege}`;

function compareTable(
  relation: RelationFacts,
  contract: TableContract,
  options: Required<CompareOptions>,
  out: string[],
): void {
  const { runtime, owner } = options;
  const at = `table ${relation.name}`;
  if (relation.kind !== 'r')
    out.push(`${at}: relkind ${relation.kind}, expected r`);
  if (relation.owner !== owner)
    out.push(`${at}: owner ${relation.owner}, expected ${owner}`);

  diffSets(
    `${at}: effective ${runtime} privileges`,
    contract.table,
    relation.runtimeEffective,
    out,
  );
  diffSets(
    `${at}: effective PUBLIC privileges`,
    [],
    relation.publicEffective,
    out,
  );
  diffSets(
    `${at}: ACL entries`,
    contract.table.map((privilege) => `${runtime}:${privilege}`),
    relation.acl.map(aclKey),
    out,
  );

  const expectedColumnAcl: string[] = [];
  for (const privilege of COLUMN_PRIVILEGES) {
    for (const column of contract.columns?.[privilege] ?? [])
      expectedColumnAcl.push(`${column}:${runtime}:${privilege}`);
  }
  diffSets(
    `${at}: column ACL entries`,
    expectedColumnAcl,
    relation.columnAcl.map(
      (entry) => `${entry.column}:${entry.grantee}:${entry.privilege}`,
    ),
    out,
  );

  for (const privilege of COLUMN_PRIVILEGES) {
    const restricted = contract.columns?.[privilege];
    if (restricted && relation.runtimeEffective.includes(privilege)) {
      out.push(
        `${at}: table-level ${privilege} bypasses the column-level restriction`,
      );
    }
    const expected = contract.table.includes(privilege)
      ? relation.columns
      : (restricted ?? []);
    const unknown = (restricted ?? []).filter(
      (column) => !relation.columns.includes(column),
    );
    if (unknown.length > 0)
      out.push(
        `${at}: contract names unknown columns ${sorted(unknown).join(',')}`,
      );
    diffSets(
      `${at}: effective ${runtime} column ${privilege}`,
      expected,
      relation.runtimeColumns[privilege] ?? [],
      out,
    );
  }
}

function compareRelations(
  snapshot: PrivilegeSnapshot,
  options: Required<CompareOptions>,
  out: string[],
): void {
  const { runtime, owner } = options;
  const byName = new Map(
    snapshot.relations.map((relation) => [relation.name, relation]),
  );
  const known = new Set([
    ...Object.keys(TABLE_CONTRACT),
    ...Object.keys(SEQUENCE_CONTRACT),
    PRISMA_HISTORY_TABLE,
  ]);

  for (const relation of snapshot.relations) {
    if (!known.has(relation.name))
      out.push(
        `relation ${relation.name} (relkind ${relation.kind}): not in the privilege contract`,
      );
  }

  for (const [name, contract] of Object.entries(TABLE_CONTRACT)) {
    const relation = byName.get(name);
    if (!relation) out.push(`table ${name}: missing`);
    else compareTable(relation, contract, options, out);
  }

  const history = byName.get(PRISMA_HISTORY_TABLE);
  if (!history) {
    out.push(`table ${PRISMA_HISTORY_TABLE}: missing`);
  } else {
    if (history.owner !== owner)
      out.push(
        `table ${PRISMA_HISTORY_TABLE}: owner ${history.owner}, expected ${owner}`,
      );
    diffSets(
      `table ${PRISMA_HISTORY_TABLE}: effective ${runtime} privileges`,
      [],
      history.runtimeEffective,
      out,
    );
    diffSets(
      `table ${PRISMA_HISTORY_TABLE}: effective PUBLIC privileges`,
      [],
      history.publicEffective,
      out,
    );
    diffSets(
      `table ${PRISMA_HISTORY_TABLE}: ACL entries`,
      [],
      history.acl.map(aclKey),
      out,
    );
    diffSets(
      `table ${PRISMA_HISTORY_TABLE}: column ACL entries`,
      [],
      history.columnAcl.map(aclKey),
      out,
    );
    for (const privilege of COLUMN_PRIVILEGES) {
      diffSets(
        `table ${PRISMA_HISTORY_TABLE}: effective ${runtime} column ${privilege}`,
        [],
        history.runtimeColumns[privilege] ?? [],
        out,
      );
    }
  }

  for (const [name, privileges] of Object.entries(SEQUENCE_CONTRACT)) {
    const sequence = byName.get(name);
    const at = `sequence ${name}`;
    if (!sequence) {
      out.push(`${at}: missing`);
      continue;
    }
    if (sequence.kind !== 'S')
      out.push(`${at}: relkind ${sequence.kind}, expected S`);
    if (sequence.owner !== owner)
      out.push(`${at}: owner ${sequence.owner}, expected ${owner}`);
    diffSets(
      `${at}: effective ${runtime} privileges`,
      privileges,
      sequence.runtimeEffective,
      out,
    );
    diffSets(
      `${at}: effective PUBLIC privileges`,
      [],
      sequence.publicEffective,
      out,
    );
    diffSets(
      `${at}: ACL entries`,
      privileges.map((privilege) => `${runtime}:${privilege}`),
      sequence.acl.map(aclKey),
      out,
    );
  }
}

function compareFunctions(
  snapshot: PrivilegeSnapshot,
  options: Required<CompareOptions>,
  out: string[],
): void {
  const key = (f: { schema: string; name: string; args: string }): string =>
    `${f.schema}.${f.name}(${f.args})`;
  const expected = new Map(FUNCTION_CONTRACT.map((f) => [key(f), f]));
  for (const fn of snapshot.functions) {
    const contract = expected.get(key(fn));
    const at = `function ${key(fn)}`;
    if (!contract) {
      out.push(
        `${at}: not in the privilege contract${fn.securityDefiner ? ' (SECURITY DEFINER)' : ''}`,
      );
      if (fn.publicExecute) out.push(`${at}: executable by PUBLIC`);
      continue;
    }
    if (fn.owner !== options.owner)
      out.push(`${at}: owner ${fn.owner}, expected ${options.owner}`);
    if (fn.securityDefiner !== contract.securityDefiner) {
      out.push(
        `${at}: SECURITY DEFINER ${String(fn.securityDefiner)}, expected ${String(contract.securityDefiner)}`,
      );
    }
    diffSets(`${at}: configuration`, contract.config, fn.config, out);
    diffSets(
      `${at}: ACL entries`,
      contract.execute.map((role) => `${role}:EXECUTE`),
      fn.acl.map(aclKey),
      out,
    );
    if (fn.publicExecute) out.push(`${at}: executable by PUBLIC`);
    if (fn.runtimeExecute !== contract.execute.includes(options.runtime)) {
      out.push(
        `${at}: effective EXECUTE for ${options.runtime} is ${String(fn.runtimeExecute)}`,
      );
    }
  }
  const present = new Set(snapshot.functions.map(key));
  for (const name of expected.keys())
    if (!present.has(name)) out.push(`function ${name}: missing`);
}

function compareSchemaAndDatabase(
  snapshot: PrivilegeSnapshot,
  options: Required<CompareOptions>,
  out: string[],
): void {
  const { runtime, owner, mode } = options;
  const { schema, database } = snapshot;
  if (schema.runtimeCreate) out.push(`schema public: ${runtime} has CREATE`);
  if (schema.publicCreate) out.push('schema public: PUBLIC has CREATE');
  // Besides PostgreSQL's built-in PUBLIC USAGE, only the human-provisioned F01 role grants may appear (Gate 3: present
  // unchanged before and after MP5): USAGE for the runtime role, USAGE and CREATE for the migration owner.
  const provisionedSchemaAcl = new Set([
    'PUBLIC:USAGE',
    `${runtime}:USAGE`,
    `${owner}:USAGE`,
    `${owner}:CREATE`,
  ]);
  diffSets(
    'schema public: ACL entries',
    [],
    schema.acl.map(aclKey).filter((k) => !provisionedSchemaAcl.has(k)),
    out,
  );
  for (const type of snapshot.types) {
    if (type.owner !== owner)
      out.push(`type ${type.name}: owner ${type.owner}, expected ${owner}`);
    if (!type.builtinAcl)
      out.push(
        `type ${type.name}: ACL differs from the PostgreSQL built-in default`,
      );
  }
  if (mode !== 'provisioned') return;

  if (schema.owner !== 'pg_database_owner')
    out.push(
      `schema public: owner ${schema.owner}, expected pg_database_owner`,
    );
  if (!schema.runtimeUsage) out.push(`schema public: ${runtime} lacks USAGE`);
  if (database.owner !== owner)
    out.push(
      `database ${database.name}: owner ${database.owner}, expected ${owner}`,
    );
  if (!database.runtimeConnect)
    out.push(`database ${database.name}: ${runtime} lacks CONNECT`);
  if (database.runtimeCreate)
    out.push(`database ${database.name}: ${runtime} has CREATE`);
  if (database.runtimeTemporary)
    out.push(`database ${database.name}: ${runtime} has TEMPORARY`);
  diffSets(
    `database ${database.name}: ACL entries`,
    [`${runtime}:CONNECT`],
    database.acl.map(aclKey),
    out,
  );
}

function compareDefaultAcl(
  snapshot: PrivilegeSnapshot,
  options: Required<CompareOptions>,
  out: string[],
): void {
  const { runtime, owner } = options;
  const key = (e: DefaultAclEntry): string =>
    `${e.role}/${e.schema ?? '*'}/${e.objtype}/${e.grantee}:${e.privilege}`;
  diffSets(
    `default privileges of ${owner}`,
    expectedOwnerDefaultAcl(owner).map(key),
    snapshot.defaultAcl.filter((e) => e.role === owner).map(key),
    out,
  );
  const foreign = snapshot.defaultAcl.filter(
    (e) =>
      e.role !== owner && (e.grantee === runtime || e.grantee === 'PUBLIC'),
  );
  diffSets(
    'default privileges of other roles for the runtime role or PUBLIC',
    [],
    foreign.map(key),
    out,
  );
}

function compareRoles(
  snapshot: PrivilegeSnapshot,
  options: Required<CompareOptions>,
  out: string[],
): void {
  const { runtime, owner } = options;
  for (const name of [runtime, owner]) {
    const role = snapshot.roles.find((r) => r.name === name);
    if (!role) {
      out.push(`role ${name}: missing`);
      continue;
    }
    for (const attribute of [
      'superuser',
      'createdb',
      'createrole',
      'bypassrls',
      'replication',
    ] as const) {
      if (role[attribute])
        out.push(`role ${name}: has ${attribute.toUpperCase()}`);
    }
  }
  const involved = snapshot.memberships.filter(
    (m) =>
      [runtime, owner].includes(m.role) || [runtime, owner].includes(m.member),
  );
  diffSets(
    'role memberships',
    [],
    involved.map((m) => `${m.member} in ${m.role}`),
    out,
  );
}

/** Compares a snapshot with the contract. Returns every difference; empty = exact match. */
export function comparePrivileges(
  snapshot: PrivilegeSnapshot,
  options: CompareOptions,
): string[] {
  const resolved: Required<CompareOptions> = {
    runtime: RUNTIME_ROLE,
    ...options,
  };
  const out: string[] = [];
  compareRelations(snapshot, resolved, out);
  compareFunctions(snapshot, resolved, out);
  compareSchemaAndDatabase(snapshot, resolved, out);
  compareDefaultAcl(snapshot, resolved, out);
  compareRoles(snapshot, resolved, out);
  return out;
}
