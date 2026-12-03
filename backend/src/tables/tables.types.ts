import type { Prisma } from '../generated/prisma/client.js';
import type { OrderStatus } from '../generated/prisma/enums.js';

/**
 * F06 restaurant tables (human-approved 2026-12-02).
 *
 * Occupancy is DERIVED from orders on every read (no persisted column). A table is OCCUPIED while at least one
 * "blocking" order exists for it:
 *   status IN (PENDING, PREPARING, READY), or status = SERVED with payment_status = UNPAID.
 * SERVED + PAID and CANCELLED (any payment status) orders never block. Enums verified against the schema:
 *   order_status = PENDING, PREPARING, READY, SERVED, CANCELLED; payment_status = UNPAID, PAID.
 * Activation (is_active) and occupancy are independent: an inactive table can still be occupied.
 */
export const MAX_TABLES = 200;
export const TABLE_NUMBER_MIN = 1;
export const TABLE_NUMBER_MAX = 9999;
export const TABLE_LABEL_MAX = 60;

export const OPEN_ORDER_STATUSES = ['PENDING', 'PREPARING', 'READY'] as const satisfies readonly OrderStatus[];

export const BLOCKING_ORDER_WHERE = {
  OR: [{ status: { in: [...OPEN_ORDER_STATUSES] } }, { status: 'SERVED', paymentStatus: 'UNPAID' }],
} satisfies Prisma.OrderWhereInput;

export type Occupancy = 'AVAILABLE' | 'OCCUPIED';

/** Owner view. Never includes the ordering token or its hash. */
export interface TableView {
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

/** Waiter view (read-only, minimal). */
export type WaiterTableView = Pick<TableView, 'id' | 'number' | 'label' | 'isActive' | 'occupancy' | 'openOrderCount'>;

/** One-time ordering link (returned only by create and rotate). */
export interface OrderingLink {
  url: string;
  issuedAt: string;
}

export interface TableWithLink {
  table: TableView;
  orderingLink: OrderingLink;
}

/** Columns read for views. ordering_token_hash is deliberately NOT selected. */
export const TABLE_VIEW_SELECT = {
  id: true,
  number: true,
  label: true,
  isActive: true,
  orderingTokenRotatedAt: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.RestaurantTableSelect;

export interface TableRow {
  id: string;
  number: number;
  label: string | null;
  isActive: boolean;
  orderingTokenRotatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export function toTableView(row: TableRow, openOrderCount: number): TableView {
  return {
    id: row.id,
    number: row.number,
    label: row.label,
    isActive: row.isActive,
    occupancy: openOrderCount > 0 ? 'OCCUPIED' : 'AVAILABLE',
    openOrderCount,
    orderingLinkIssuedAt: row.orderingTokenRotatedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toWaiterView(view: TableView): WaiterTableView {
  return {
    id: view.id,
    number: view.number,
    label: view.label,
    isActive: view.isActive,
    occupancy: view.occupancy,
    openOrderCount: view.openOrderCount,
  };
}

/** Minimal shape returned by the internal F11 resolver. */
export interface OrderableTable {
  id: string;
  number: number;
  label: string | null;
}
