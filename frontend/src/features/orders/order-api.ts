import { ApiError, apiGet, apiPost } from '../../lib/api-client';
import { parseImageUrl } from '../images/image-url';

/** F11 limits (decision D3) - the server enforces them again. */
export const MAX_ORDER_LINES = 20;
export const MAX_LINE_QUANTITY = 20;
export const MAX_ORDER_ITEMS = 50;
export const MAX_INSTRUCTIONS_LENGTH = 300;

/** F06 table token / F11 tracking token format: 32 random bytes as unpadded base64url. */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface PublicDish {
  id: string;
  name: string;
  description: string | null;
  /** Canonical "N.dd". */
  price: string;
  /** Maintenance Phase 3: published dish image, or null. */
  imageUrl?: string | null;
}

export interface PublicCategory {
  id: string;
  name: string;
  items: PublicDish[];
}

export interface OrderTable {
  number: number;
  label: string | null;
}

export interface PlacedOrderLine {
  name: string;
  unitPrice: string;
  quantity: number;
  instructions: string | null;
  lineTotal: string;
}

export interface PlacedOrder {
  orderNumber: number;
  status: string;
  table: OrderTable;
  items: PlacedOrderLine[];
  subtotal: string;
  createdAt: string;
}

export interface OrderLineInput {
  menuItemId: string;
  quantity: number;
  instructions?: string;
}

/** "Table 7" or "Table 7 · Window". */
export function tableName(table: OrderTable): string {
  return table.label === null ? `Table ${String(table.number)}` : `Table ${String(table.number)} · ${table.label}`;
}

const MONEY = /^\d{1,8}\.\d{2}$/;
const unexpected = () => new ApiError('Unexpected response from the server.', null);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isString = (value: unknown): value is string => typeof value === 'string';
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';

function parseDish(value: unknown): PublicDish {
  if (!isRecord(value)) throw unexpected();
  const { id, name, description, price } = value;
  if (!isString(id) || !isString(name) || !isNullableString(description) || !isString(price) || !MONEY.test(price)) {
    throw unexpected();
  }
  return { id, name, description, price, imageUrl: parseImageUrl(value['imageUrl']) };
}

function parseCategory(value: unknown): PublicCategory {
  if (!isRecord(value)) throw unexpected();
  const { id, name, items } = value;
  if (!isString(id) || !isString(name) || !Array.isArray(items)) throw unexpected();
  return { id, name, items: items.map(parseDish) };
}

function parseTable(value: unknown): OrderTable {
  if (!isRecord(value)) throw unexpected();
  const { number, label } = value;
  if (typeof number !== 'number' || !Number.isInteger(number) || !isNullableString(label)) throw unexpected();
  return { number, label };
}

function parseLine(value: unknown): PlacedOrderLine {
  if (!isRecord(value)) throw unexpected();
  const { name, unitPrice, quantity, instructions, lineTotal } = value;
  if (
    !isString(name) ||
    !isString(unitPrice) ||
    !MONEY.test(unitPrice) ||
    typeof quantity !== 'number' ||
    !Number.isInteger(quantity) ||
    !isNullableString(instructions) ||
    !isString(lineTotal) ||
    !MONEY.test(lineTotal)
  ) {
    throw unexpected();
  }
  return { name, unitPrice, quantity, instructions, lineTotal };
}

export function parsePlacedOrder(value: unknown): PlacedOrder {
  if (!isRecord(value)) throw unexpected();
  const { orderNumber, status, table, items, subtotal, createdAt } = value;
  if (
    !Array.isArray(items) ||
    typeof orderNumber !== 'number' ||
    !Number.isInteger(orderNumber) ||
    !isString(status) ||
    !isString(subtotal) ||
    !MONEY.test(subtotal) ||
    !isString(createdAt)
  ) {
    throw unexpected();
  }
  return {
    orderNumber,
    status,
    table: parseTable(table),
    items: items.map(parseLine),
    subtotal,
    createdAt,
  };
}

/** Public customer menu (F09 GET /menu): active categories with available dishes only. */
export async function fetchPublicMenu(signal?: AbortSignal): Promise<PublicCategory[]> {
  const body = await apiGet<{ categories?: unknown }>('/menu', { signal });
  if (!Array.isArray(body.categories)) throw unexpected();
  return body.categories.map(parseCategory);
}

/** Resolves the table behind a QR token; the token travels in the body, never in the URL. */
export async function verifyTable(tableToken: string): Promise<OrderTable> {
  return parseTable((await apiPost<{ table?: unknown }>('/orders/verify-table', { tableToken })).table);
}

/** Places the order. Sends ONLY ids, quantities and instructions - prices and totals come from the server. */
export async function placeOrder(input: {
  tableToken: string;
  trackingToken: string;
  items: OrderLineInput[];
}): Promise<{ order: PlacedOrder; replayed: boolean }> {
  const body = await apiPost<{ order?: unknown; replayed?: unknown }>('/orders', input, { timeoutMs: 15_000 });
  if (typeof body.replayed !== 'boolean') throw unexpected();
  return { order: parsePlacedOrder(body.order), replayed: body.replayed };
}

/** F15: current status of the orders behind these tracking tokens. The tokens travel in the body, never in the URL. */
export async function trackOrders(trackingTokens: string[], signal?: AbortSignal): Promise<PlacedOrder[]> {
  const body = await apiPost<{ orders?: unknown }>('/orders/track', { trackingTokens }, { signal });
  if (!Array.isArray(body.orders)) throw unexpected();
  return body.orders.map(parsePlacedOrder);
}

/** 256-bit random order reference (decision D5), reused on retries so a resubmit never creates a second order. */
export function newTrackingToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
