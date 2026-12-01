/**
 * OFFLINE tests for the table content fingerprint helper (fake client; no database).
 */
import {
  changedTables,
  type DatabaseFingerprint,
  fingerprintDatabase,
  quoteTable,
  rowCounts,
  rowDigestSql,
} from './db-fingerprint.ts';
import type { Queryable } from './schema-check-guard.ts';

describe('quoteTable / rowDigestSql', () => {
  it('quotes validated catalog names and rejects anything else', () => {
    expect(quoteTable('staff_sessions')).toBe('public."staff_sessions"');
    for (const bad of ['Users', 'a"b', 'x; DROP TABLE users', '', '1abc', 'a-b']) {
      expect(() => quoteTable(bad)).toThrow(/Unexpected table name/);
    }
  });

  it('orders by the bytea digest (byte-wise, no collation and no ordinal)', () => {
    expect(rowDigestSql('users')).toBe(
      `SELECT encode(s.d, 'hex') AS h FROM (SELECT sha256(convert_to(row_to_json(t)::text, 'UTF8')) AS d FROM public."users" t) s ORDER BY s.d`,
    );
  });
});

describe('changedTables / rowCounts', () => {
  const fp = (entries: [string, number, string][]): DatabaseFingerprint =>
    new Map(entries.map(([name, rows, digest]) => [name, { rows, digest }]));

  it('reports only names of changed, added or removed tables', () => {
    const before = fp([
      ['users', 2, 'a'],
      ['orders', 0, 'e'],
      ['payments', 0, 'e'],
    ]);
    const after = fp([
      ['users', 2, 'b'],
      ['orders', 0, 'e'],
      ['extra', 0, 'e'],
    ]);
    expect(changedTables(before, after)).toEqual(['extra', 'payments', 'users']);
    expect(changedTables(before, before)).toEqual([]);
    expect(rowCounts(before)).toEqual({ users: 2, orders: 0, payments: 0 });
  });
});

describe('fingerprintDatabase (fake client)', () => {
  function fake(rowsByTable: Record<string, string[]>, failOn?: RegExp): Queryable & { sql: string[] } {
    const sql: string[] = [];
    let current: string[] = [];
    const query = (text: string): Promise<{ rows: unknown[] }> => {
      sql.push(text);
      if (failOn?.test(text)) return Promise.reject(new Error('boom'));
      if (text.includes('FROM pg_class'))
        return Promise.resolve({ rows: Object.keys(rowsByTable).map((name) => ({ name })) });
      const declared = /public\."([a-z_]+)"/.exec(text);
      if (text.startsWith('DECLARE') && declared?.[1]) current = [...(rowsByTable[declared[1]] ?? [])];
      if (text.startsWith('FETCH')) return Promise.resolve({ rows: current.splice(0, 1000).map((h) => ({ h })) });
      return Promise.resolve({ rows: [] });
    };
    return { query: query as unknown as Queryable['query'], sql };
  }

  it('reads all tables in one REPEATABLE READ READ ONLY snapshot with UTC and always rolls back', async () => {
    const client = fake({ users: ['aa', 'bb'], _prisma_migrations: ['cc'], orders: [] });
    const result = await fingerprintDatabase(client, ['_prisma_migrations']);
    expect(client.sql[0]).toBe('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    expect(client.sql[1]).toBe("SET LOCAL TimeZone = 'UTC'");
    expect(client.sql.at(-1)).toBe('ROLLBACK');
    expect(client.sql.some((s) => s.includes('_prisma_migrations"'))).toBe(false);
    expect(rowCounts(result)).toEqual({ users: 2, orders: 0 });
    expect(result.get('users')?.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('streams in batches of 1000 and detects a single changed row', async () => {
    const many = Array.from({ length: 2500 }, (_, i) => i.toString(16).padStart(64, '0'));
    const a = await fingerprintDatabase(fake({ users: many }));
    const changed = [...many];
    changed[1234] = 'f'.repeat(64);
    const b = await fingerprintDatabase(fake({ users: changed }));
    expect(a.get('users')?.rows).toBe(2500);
    expect(changedTables(a, b)).toEqual(['users']);
    expect(changedTables(a, await fingerprintDatabase(fake({ users: many })))).toEqual([]);
  });

  it('rolls back when a query fails', async () => {
    const client = fake({ users: ['aa'] }, /^DECLARE/);
    await expect(fingerprintDatabase(client)).rejects.toThrow('boom');
    expect(client.sql.at(-1)).toBe('ROLLBACK');
  });
});
