/**
 * Content fingerprint of database tables (F02 Gate C maintenance, human-approved 2026-12-01, R5).
 *
 * Serialization: every row is serialised by PostgreSQL itself with row_to_json(t)::text (columns in table
 *   order, JSON-standard value forms), encoded as UTF-8 and hashed with sha256() inside the database.
 * Ordering: row digests are ordered by the raw bytea digest, which PostgreSQL compares byte-wise (no collation),
 *   so the order is deterministic on every machine. Identical rows contribute identical digests (multiset).
 * Snapshot: all tables are read in ONE `REPEATABLE READ READ ONLY` transaction (one consistent snapshot) with
 *   `SET LOCAL TimeZone = 'UTC'`, so timestamptz values always serialise the same way.
 * Memory: only 64-character hex digests leave the database, fetched in batches of 1000 through a server-side
 *   cursor (DECLARE/FETCH, plain node-postgres, no extra package) and folded into one Node SHA-256 per table.
 *   Row contents never reach Node.
 * Disclosure: callers compare fingerprints and report ONLY the names of tables whose content changed. Digests
 *   and row data are never printed or placed in assertion messages.
 */
import { createHash } from 'node:crypto';
import type { Queryable } from './schema-check-guard.ts';

export interface TableFingerprint {
  rows: number;
  /** SHA-256 over the ordered per-row SHA-256 digests. Never log this value. */
  digest: string;
}

export type DatabaseFingerprint = Map<string, TableFingerprint>;

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
const BATCH = 1000;

/** Quotes a catalog table name after strict validation (never used with user input). */
export function quoteTable(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error('Unexpected table name in catalog; refusing to fingerprint.');
  return `public."${name}"`;
}

/** Per-table row-digest query, ordered byte-wise by the bytea digest. */
export function rowDigestSql(table: string): string {
  return (
    `SELECT encode(s.d, 'hex') AS h FROM (` +
    `SELECT sha256(convert_to(row_to_json(t)::text, 'UTF8')) AS d FROM ${quoteTable(table)} t` +
    `) s ORDER BY s.d`
  );
}

/**
 * Fingerprints every ordinary/partitioned table in schema public except `exclude`, in one read-only snapshot.
 * The caller must not be inside a transaction.
 */
export async function fingerprintDatabase(
  client: Queryable,
  exclude: readonly string[] = [],
): Promise<DatabaseFingerprint> {
  const fingerprint: DatabaseFingerprint = new Map();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL TimeZone = 'UTC'");
    const tables = await client.query<{ name: string }>(
      `SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY 1`,
    );
    for (const { name } of tables.rows) {
      if (exclude.includes(name)) continue;
      const hash = createHash('sha256');
      let rows = 0;
      await client.query(`DECLARE fingerprint_cursor NO SCROLL CURSOR FOR ${rowDigestSql(name)}`);
      for (;;) {
        const batch = await client.query<{ h: string }>(`FETCH FORWARD ${BATCH} FROM fingerprint_cursor`);
        for (const row of batch.rows) {
          hash.update(row.h);
          hash.update('\n');
        }
        rows += batch.rows.length;
        if (batch.rows.length < BATCH) break;
      }
      await client.query('CLOSE fingerprint_cursor');
      fingerprint.set(name, { rows, digest: hash.digest('hex') });
    }
  } finally {
    await client.query('ROLLBACK');
  }
  return fingerprint;
}

/** Names of tables whose content differs (changed, added or removed). Never returns digests. */
export function changedTables(before: DatabaseFingerprint, after: DatabaseFingerprint): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names]
    .filter((name) => {
      const a = before.get(name);
      const b = after.get(name);
      if (a === undefined || b === undefined) return true;
      return a.rows !== b.rows || a.digest !== b.digest;
    })
    .sort();
}

/** Loggable summary: table names and row counts only. */
export function rowCounts(fingerprint: DatabaseFingerprint): Record<string, number> {
  return Object.fromEntries([...fingerprint].map(([name, value]) => [name, value.rows]));
}
