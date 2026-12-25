/**
 * SM-TIME-01 Gate D manifest core: facts query, decisions, canonical form, SHA-256, reverse manifest, state detection.
 *
 * Timestamps leave PostgreSQL only as text formatted by PostgreSQL (microseconds kept) and as exact integer
 * microseconds; they never pass through JavaScript Date. The manifest holds table names, primary keys (uuids), column
 * names, old/new timestamps and reasons: no e-mail, token, hash, name or amount.
 */
import { createHash } from 'node:crypto';
import {
  columnNames,
  decide,
  ident,
  LINK_WINDOW_US,
  MANIFEST_FORMAT,
  MANIFEST_FORMAT_V1,
  MATRIX,
  matrixFor,
  type RelatedEvidence,
  type RuleVersion,
  versionOf,
  rowKeepsInvariants,
  SHIFT_US,
  TOLERANCE_US,
  SETUP_TOKEN_TTL_US,
  EMAIL_DELAY_US,
  TS_FORMAT,
  TS_TEXT,
  UUID,
  type TableSpec,
  type Verdict,
  tableSpec,
} from './matrix.ts';

export type { Queryable } from '../schema-check-guard.ts';
import type { Queryable } from '../schema-check-guard.ts';

export interface Entry {
  table: string;
  pk: string[];
  column: string;
  old: string;
  new: string;
  reason: string;
}
export interface Excluded {
  table: string;
  pk: string[];
  column: string;
  value: string;
  reason: string;
}
export interface ColumnCounts {
  correct: number;
  aligned: number;
  excluded: number;
  null: number;
}
export interface ManifestContent {
  format: string;
  kind: 'forward' | 'reverse';
  database: string;
  matrixSha256: string;
  rules: Record<string, string>;
  counts: Record<string, { rows: number; columns: Record<string, ColumnCounts> }>;
  entries: Entry[];
  excluded: Excluded[];
  forwardContentSha256?: string;
}
export interface ManifestFile extends ManifestContent {
  contentSha256: string;
  meta: { generatedAt: string; generatedBy: string; databaseOid: string };
  sha256: string;
}

/** Canonical JSON: object keys sorted recursively, no whitespace; bigint as decimal string. */
export function canonical(value: unknown): string {
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
export const matrixSha256 = (version: RuleVersion = 2): string => sha256(canonical(matrixFor(version)));
export const RULES_V1: Record<string, string> = {
  shiftUs: SHIFT_US.toString(),
  toleranceUs: TOLERANCE_US.toString(),
  setupTokenTtlUs: SETUP_TOKEN_TTL_US.toString(),
  emailDelayUs: EMAIL_DELAY_US.toString(),
};
export const RULES: Record<string, string> = { ...RULES_V1, linkWindowUs: LINK_WINDOW_US.toString() };
export const rulesFor = (version: RuleVersion): Record<string, string> => (version === 1 ? RULES_V1 : RULES);
export const formatFor = (version: RuleVersion): string => (version === 1 ? MANIFEST_FORMAT_V1 : MANIFEST_FORMAT);
export const keyOf = (e: { table: string; pk: string[]; column: string }): string => `${e.table}|${e.pk.join('|')}|${e.column}`;

/** Text form of the primary key in SQL (uuid text, '|'-joined for composite keys). */
export function pkSql(spec: TableSpec, alias = 't'): string {
  return spec.pk.map((c) => `${alias}.${ident(c, spec.pk)}::text`).join(` || '|' || `);
}

/** Facts query for one allowlisted table: keys, UUIDv7 anchor (µs), per column exact µs + old/new text, and (format 2)
 * the related-row evidence of rules L / B (fixed SQL text from the allowlist, never input). */
export function factsSql(spec: TableSpec, version: RuleVersion = 2): string {
  const cols = columnNames(spec);
  const anchor = spec.anchor.expression; // fixed text from the allowlist, never input
  const parts = cols.map((c) => {
    const q = `t.${ident(c, cols)}`;
    const col = spec.columns.find((x) => x.column === c);
    const related: string[] = [];
    if (version === 2 && col?.link !== undefined) related.push(`array_to_string(ARRAY(${col.link.refs}), ',') AS "${c}__refs"`);
    if (version === 2 && col?.bracket !== undefined) {
      related.push(`(${col.bracket.lower})::text AS "${c}__lo"`, `(${col.bracket.upper})::text AS "${c}__hi"`);
    }
    return (
      `(extract(epoch FROM ${q}) * 1000000)::bigint::text AS "${c}__us", ` +
      `to_char(${q} AT TIME ZONE 'UTC', ${TS_FORMAT}) AS "${c}__old", ` +
      `to_char((${q} + interval '5 hours') AT TIME ZONE 'UTC', ${TS_FORMAT}) AS "${c}__new"` +
      related.map((r) => `, ${r}`).join('')
    );
  });
  return (
    `SELECT ${pkSql(spec)} AS pk, ` +
    `CASE WHEN substr(${anchor}::text, 15, 1) = '7' ` +
    `THEN (('x' || substr(replace(${anchor}::text, '-', ''), 1, 12))::bit(48)::bigint * 1000)::text END AS anchor_us, ` +
    `${parts.join(', ')} FROM public.${ident(spec.table, [spec.table])} t ${spec.anchor.join === undefined ? '' : `LEFT ${spec.anchor.join}`} ` +
    `ORDER BY ${spec.pk.map((c) => `t.${ident(c, spec.pk)}`).join(', ')}`
  );
}

export interface ValueVerdict extends Verdict {
  table: string;
  pk: string[];
  column: string;
  creation: boolean;
  old: string;
  new: string;
}

type FactRow = Record<string, string | null>;

const bigOrNull = (text: string | null | undefined): bigint | null => (text === null || text === undefined || text === '' ? null : BigInt(text));

/** Pure: decisions for one table's fact rows (rule S, rule D, format 2 rules L / B, row guard). */
export function decideTable(spec: TableSpec, rows: FactRow[], version: RuleVersion = 2): ValueVerdict[] {
  const out: ValueVerdict[] = [];
  for (const row of rows) {
    const pk = (row.pk ?? '').split('|');
    if (pk.length !== spec.pk.length || !pk.every((k) => UUID.test(k))) throw new Error('Unexpected primary key form.');
    const anchor = row.anchor_us === null || row.anchor_us === undefined ? null : BigInt(row.anchor_us);
    const verdicts = new Map<string, Verdict>();
    const values: Record<string, bigint | null> = {};
    for (const col of spec.columns) {
      const us = row[`${col.column}__us`];
      values[col.column] = us === null || us === undefined ? null : BigInt(us);
    }
    for (const col of spec.columns) {
      const v = values[col.column] ?? null;
      if (v === null) continue;
      const base =
        col.derived === undefined
          ? undefined
          : { verdict: verdicts.get(col.derived.base) ?? { decision: 'EXCLUDED' as const, reason: 'BASE_NULL' }, valueUs: values[col.derived.base] ?? null };
      const evidence: RelatedEvidence | undefined =
        version === 2 && (col.link !== undefined || col.bracket !== undefined)
          ? {
              refs: (row[`${col.column}__refs`] ?? '').split(',').filter((x) => x !== '').map((x) => BigInt(x)),
              lower: bigOrNull(row[`${col.column}__lo`]),
              upper: bigOrNull(row[`${col.column}__hi`]),
            }
          : undefined;
      verdicts.set(col.column, decide(v, anchor, col, base, evidence));
    }
    const after: Record<string, bigint | null> = { ...values };
    for (const [c, verdict] of verdicts) {
      const v = values[c];
      if (verdict.decision === 'CORRECT' && v !== null && v !== undefined) after[c] = v + SHIFT_US;
    }
    const guardFails = !rowKeepsInvariants(spec, values, after);
    for (const col of spec.columns) {
      const verdict = verdicts.get(col.column);
      if (verdict === undefined) continue;
      const final: Verdict = guardFails && verdict.decision === 'CORRECT' ? { decision: 'EXCLUDED', reason: 'ROW_INVARIANT_GUARD' } : verdict;
      const old = row[`${col.column}__old`] ?? '';
      const next = row[`${col.column}__new`] ?? '';
      if (!TS_TEXT.test(old) || !TS_TEXT.test(next)) throw new Error('Unexpected timestamp text form.');
      out.push({ ...final, table: spec.table, pk, column: col.column, creation: col.creation === true, old, new: next });
    }
  }
  return out;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
function order(a: { table: string; pk: string[]; column: string }, b: { table: string; pk: string[]; column: string }): number {
  const ta = MATRIX.findIndex((s) => s.table === a.table);
  const tb = MATRIX.findIndex((s) => s.table === b.table);
  if (ta !== tb) return ta - tb;
  const p = cmp(a.pk.join('|'), b.pk.join('|'));
  if (p !== 0) return p;
  const spec = tableSpec(a.table);
  return columnNames(spec).indexOf(a.column) - columnNames(spec).indexOf(b.column);
}

/** Reads all facts (caller provides the transaction) and returns the deterministic content plus every verdict. */
export async function collect(
  client: Queryable,
  database: string,
  version: RuleVersion = 2,
): Promise<{ content: ManifestContent; verdicts: Map<string, ValueVerdict> }> {
  const counts: ManifestContent['counts'] = {};
  const entries: Entry[] = [];
  const excluded: Excluded[] = [];
  const verdicts = new Map<string, ValueVerdict>();
  for (const spec of MATRIX) {
    const facts = await client.query<FactRow>(factsSql(spec, version));
    const total = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM public.${ident(spec.table, [spec.table])}`);
    if (String(facts.rows.length) !== total.rows[0]?.n) throw new Error('Fact rows do not match the table row count.');
    const columns: Record<string, ColumnCounts> = {};
    for (const c of columnNames(spec)) {
      const nulls = facts.rows.filter((r) => r[`${c}__us`] === null).length;
      columns[c] = { correct: 0, aligned: 0, excluded: 0, null: nulls };
    }
    for (const v of decideTable(spec, facts.rows, version)) {
      verdicts.set(keyOf(v), v);
      const bucket = columns[v.column];
      if (bucket === undefined) throw new Error('Unexpected column.');
      if (v.decision === 'CORRECT') {
        bucket.correct += 1;
        entries.push({ table: v.table, pk: v.pk, column: v.column, old: v.old, new: v.new, reason: v.reason });
      } else if (v.decision === 'ALIGNED') {
        bucket.aligned += 1;
      } else {
        bucket.excluded += 1;
        excluded.push({ table: v.table, pk: v.pk, column: v.column, value: v.old, reason: v.reason });
      }
    }
    counts[spec.table] = { rows: facts.rows.length, columns };
  }
  entries.sort(order);
  excluded.sort(order);
  const content: ManifestContent = {
    format: formatFor(version),
    kind: 'forward',
    database,
    matrixSha256: matrixSha256(version),
    rules: rulesFor(version),
    counts,
    entries,
    excluded,
  };
  return { content, verdicts };
}

export function sealManifest(content: ManifestContent, meta: ManifestFile['meta']): ManifestFile {
  const contentSha256 = sha256(canonical(content));
  const body = { ...content, contentSha256, meta };
  return { ...body, sha256: sha256(canonical(body)) };
}

export function contentOf(file: ManifestFile): ManifestContent {
  const content: ManifestContent = {
    format: file.format,
    kind: file.kind,
    database: file.database,
    matrixSha256: file.matrixSha256,
    rules: file.rules,
    counts: file.counts,
    entries: file.entries,
    excluded: file.excluded,
  };
  if (file.forwardContentSha256 !== undefined) content.forwardContentSha256 = file.forwardContentSha256;
  return content;
}

/** Exact inverse: same keys, old and new swapped; carries the forward content hash. */
export function deriveReverse(forward: ManifestFile): ManifestContent {
  if (forward.kind !== 'forward') throw new Error('A reverse manifest is derived from a forward manifest only.');
  return {
    format: forward.format,
    kind: 'reverse',
    database: forward.database,
    matrixSha256: forward.matrixSha256,
    rules: forward.rules,
    counts: forward.counts,
    entries: forward.entries.map((e) => ({ ...e, old: e.new, new: e.old, reason: `REVERSE_${e.reason}` })),
    excluded: [],
    forwardContentSha256: forward.contentSha256,
  };
}

/** Exact microseconds of a manifest timestamp text (integer arithmetic; no Date object holds the value). */
export function textToUs(text: string): bigint {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/.exec(text);
  if (m === null) throw new Error('Unexpected timestamp text form.');
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  return BigInt(ms) * 1000n + BigInt(m[7] ?? '0');
}

/** Integrity and structure verification of a manifest file; returns it typed. Throws on any deviation. */
export function verifyManifest(raw: unknown, expectedSha256: string, database: string): ManifestFile {
  if (!/^[0-9a-f]{64}$/.test(expectedSha256)) throw new Error('The expected SHA-256 must be 64 lowercase hex characters.');
  const loose = raw as Partial<ManifestFile> | null;
  if (loose === null || typeof loose !== 'object' || (loose.format !== MANIFEST_FORMAT && loose.format !== MANIFEST_FORMAT_V1)) {
    throw new Error('Unknown manifest format.');
  }
  const version = versionOf(loose.format);
  const kind: unknown = loose.kind;
  if (kind !== 'forward' && kind !== 'reverse') throw new Error('Unknown manifest kind.');
  const file = loose as ManifestFile;
  const { sha256: recorded, ...body } = file;
  if (sha256(canonical(body)) !== recorded || recorded !== expectedSha256) throw new Error('Manifest SHA-256 mismatch.');
  if (sha256(canonical(contentOf(file))) !== file.contentSha256) throw new Error('Manifest content SHA-256 mismatch.');
  if (file.database !== database) throw new Error('The manifest was generated for another database.');
  if (file.matrixSha256 !== matrixSha256(version) || canonical(file.rules) !== canonical(rulesFor(version))) {
    throw new Error('The manifest was generated with another matrix or rule set.');
  }
  if (file.kind === 'reverse' && !/^[0-9a-f]{64}$/.test(file.forwardContentSha256 ?? '')) throw new Error('Reverse manifest without forward hash.');
  const seen = new Set<string>();
  let previous: Entry | undefined;
  for (const e of file.entries) {
    const spec = tableSpec(e.table);
    ident(e.column, columnNames(spec));
    if (!Array.isArray(e.pk) || e.pk.length !== spec.pk.length || !e.pk.every((k) => UUID.test(k))) throw new Error('Bad key.');
    if (!TS_TEXT.test(e.old) || !TS_TEXT.test(e.new)) throw new Error('Bad timestamp text.');
    const delta = textToUs(e.new) - textToUs(e.old);
    if (delta !== (file.kind === 'forward' ? SHIFT_US : -SHIFT_US)) throw new Error('An entry is not an exact 5-hour change.');
    const key = keyOf(e);
    if (seen.has(key)) throw new Error('Duplicate manifest entry.');
    seen.add(key);
    if (previous !== undefined && order(previous, e) >= 0) throw new Error('Manifest entries are not in canonical order.');
    previous = e;
  }
  return file;
}

export type ManifestState = 'UNAPPLIED' | 'APPLIED' | 'MIXED';

/** current: key -> current value text (null = NULL, undefined = row missing). */
export function detectState(entries: readonly Entry[], current: Map<string, string | null | undefined>) {
  const tally = { old: 0, new: 0, other: 0, missing: 0 };
  for (const e of entries) {
    const v = current.get(keyOf(e));
    if (v === undefined) tally.missing += 1;
    else if (v === e.old) tally.old += 1;
    else if (v === e.new) tally.new += 1;
    else tally.other += 1;
  }
  const n = entries.length;
  const state: ManifestState = tally.old === n ? 'UNAPPLIED' : tally.new === n && n > 0 ? 'APPLIED' : 'MIXED';
  return { state, tally };
}

/** Reads the current text value of every manifest entry (one query per table and column; parameterized keys). */
export async function currentValues(client: Queryable, entries: readonly Entry[]): Promise<Map<string, string | null | undefined>> {
  const out = new Map<string, string | null | undefined>();
  const groups = new Map<string, Entry[]>();
  for (const e of entries) groups.set(`${e.table}|${e.column}`, [...(groups.get(`${e.table}|${e.column}`) ?? []), e]);
  for (const list of groups.values()) {
    const first = list[0];
    if (first === undefined) continue;
    const spec = tableSpec(first.table);
    const col = ident(first.column, columnNames(spec));
    const res = await client.query<{ k: string; v: string | null }>(
      `SELECT ${pkSql(spec)} AS k, to_char(t.${col} AT TIME ZONE 'UTC', ${TS_FORMAT}) AS v
         FROM public.${ident(spec.table, [spec.table])} t WHERE ${pkSql(spec)} = ANY($1::text[])`,
      [list.map((e) => e.pk.join('|'))],
    );
    const found = new Map(res.rows.map((r) => [r.k, r.v]));
    for (const e of list) out.set(keyOf(e), found.has(e.pk.join('|')) ? (found.get(e.pk.join('|')) ?? null) : undefined);
  }
  return out;
}
