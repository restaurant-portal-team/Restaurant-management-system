import { formatCents } from '../menu/money.js';

/** F11 limits (decision D3, human-approved 2026-12-21). */
export const MAX_ORDER_LINES = 20;
export const MAX_LINE_QUANTITY = 20;
export const MAX_ORDER_ITEMS = 50;
export const MAX_INSTRUCTIONS_LENGTH = 300;
/** Decision D6: at most this many PENDING orders per table. */
export const MAX_PENDING_ORDERS_PER_TABLE = 10;

export type CustomerOrderStatus = 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';

/** Customer-safe order line: snapshots only (no menu item id, ingredients or stock). */
export interface CustomerOrderLineView {
  name: string;
  unitPrice: string;
  quantity: number;
  instructions: string | null;
  lineTotal: string;
}

/** Customer-safe order view (allowlist): no internal ids, token hashes, staff or inventory data. */
export interface CustomerOrderView {
  orderNumber: number;
  status: CustomerOrderStatus;
  table: { number: number; label: string | null };
  items: CustomerOrderLineView[];
  subtotal: string;
  createdAt: string;
}

export interface SnapshotLine {
  name: string;
  unitPriceCents: bigint;
  quantity: number;
  instructions: string | null;
  sortKey: string;
}

/** Lines sorted by name then a stable key, so a fresh and a replayed order render identically. */
export function toCustomerOrderView(
  order: { orderNumber: number; status: CustomerOrderStatus; createdAt: Date },
  table: { number: number; label: string | null },
  lines: SnapshotLine[],
): CustomerOrderView {
  const sorted = [...lines].sort((a, b) =>
    a.name === b.name ? (a.sortKey < b.sortKey ? -1 : 1) : a.name < b.name ? -1 : 1,
  );
  const subtotal = sorted.reduce((sum, line) => sum + line.unitPriceCents * BigInt(line.quantity), 0n);
  return {
    orderNumber: order.orderNumber,
    status: order.status,
    table: { number: table.number, label: table.label },
    items: sorted.map((line) => ({
      name: line.name,
      unitPrice: formatCents(line.unitPriceCents),
      quantity: line.quantity,
      instructions: line.instructions,
      lineTotal: formatCents(line.unitPriceCents * BigInt(line.quantity)),
    })),
    subtotal: formatCents(subtotal),
    createdAt: order.createdAt.toISOString(),
  };
}

/** Prisma Decimal (or a test string) with 2 decimals -> exact cents. */
export function decimalToCents(value: { toFixed(digits: number): string } | string): bigint {
  const raw = typeof value === 'string' ? value : value.toFixed(2);
  const [whole = '0', fraction = ''] = raw.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0').slice(0, 2));
}
