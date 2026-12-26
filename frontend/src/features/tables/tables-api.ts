import { ApiError, apiGet, apiPatch, apiPost } from '../../lib/api-client';

/**
 * F06 restaurant tables. Occupancy is derived by the API from orders; activation and occupancy are independent.
 * The API never returns ordering tokens or their hashes, except the one-time link from create/rotate.
 */
export type Occupancy = 'AVAILABLE' | 'OCCUPIED';

export interface RestaurantTable {
  id: string;
  number: number;
  label: string | null;
  isActive: boolean;
  occupancy: Occupancy;
  openOrderCount: number;
  orderingLinkIssuedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * One-time customer ordering link. Kept ONLY in the one-time dialog's component state: never in the query
 * cache, the mutation cache, web storage, logs or error reports.
 */
export interface OrderingLink {
  url: string;
  issuedAt: string;
}

export const TABLE_NUMBER_MIN = 1;
export const TABLE_NUMBER_MAX = 9999;
export const TABLE_LABEL_MAX = 60;

const unexpected = () => new ApiError('Unexpected response from the server.', null);
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';

function parseTable(value: unknown): RestaurantTable {
  if (typeof value !== 'object' || value === null) throw unexpected();
  const { id, number, label, isActive, occupancy, openOrderCount, orderingLinkIssuedAt, createdAt, updatedAt } =
    value as Record<string, unknown>;
  if (
    typeof id !== 'string' ||
    typeof number !== 'number' ||
    !Number.isInteger(number) ||
    !isNullableString(label) ||
    typeof isActive !== 'boolean' ||
    (occupancy !== 'AVAILABLE' && occupancy !== 'OCCUPIED') ||
    typeof openOrderCount !== 'number' ||
    !isNullableString(orderingLinkIssuedAt) ||
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string'
  ) {
    throw unexpected();
  }
  return { id, number, label, isActive, occupancy, openOrderCount, orderingLinkIssuedAt, createdAt, updatedAt };
}

/** Accepts only http(s)://host/menu#table=<43-char token> without credentials or query (defence in depth). */
export function parseOrderingLink(value: unknown): OrderingLink {
  if (typeof value !== 'object' || value === null) throw unexpected();
  const { url, issuedAt } = value as Record<string, unknown>;
  if (typeof url !== 'string' || typeof issuedAt !== 'string') throw unexpected();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw unexpected();
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.pathname !== '/menu' ||
    !/^#table=[A-Za-z0-9_-]{43}$/.test(parsed.hash)
  ) {
    throw unexpected();
  }
  return { url, issuedAt };
}

export async function fetchTables(signal?: AbortSignal): Promise<RestaurantTable[]> {
  const body = await apiGet<{ tables?: unknown }>('/tables', { signal });
  if (!Array.isArray(body.tables)) throw unexpected();
  return body.tables.map(parseTable);
}

export interface TableInput {
  number: number;
  label: string | null;
}

export interface TableWithLink {
  table: RestaurantTable;
  orderingLink: OrderingLink;
}

function withLink(body: { table?: unknown; orderingLink?: unknown }): TableWithLink {
  return { table: parseTable(body.table), orderingLink: parseOrderingLink(body.orderingLink) };
}

export async function createTable(input: TableInput, signal?: AbortSignal): Promise<TableWithLink> {
  return withLink(await apiPost<{ table?: unknown; orderingLink?: unknown }>('/tables', input, { signal }));
}

export type TableChanges = Partial<TableInput> & { isActive?: boolean };

export async function updateTable(id: string, changes: TableChanges): Promise<RestaurantTable> {
  const body = await apiPatch<{ table?: unknown }>(`/tables/${encodeURIComponent(id)}`, changes);
  return parseTable(body.table);
}

/** expectedIssuedAt is the orderingLinkIssuedAt the Owner currently sees (compare-and-swap on the server). */
export async function rotateOrderingLink(
  id: string,
  expectedIssuedAt: string | null,
  signal?: AbortSignal,
): Promise<TableWithLink> {
  return withLink(
    await apiPost<{ table?: unknown; orderingLink?: unknown }>(
      `/tables/${encodeURIComponent(id)}/ordering-link`,
      { expectedIssuedAt },
      { signal },
    ),
  );
}

/** Trim and collapse whitespace like the server; '' means "no label". */
export function normalizeLabelInput(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

export function tableTitle(table: Pick<RestaurantTable, 'number'>): string {
  return `Table ${table.number}`;
}
