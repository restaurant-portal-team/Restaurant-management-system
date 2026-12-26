import type { Prisma } from '../generated/prisma/client.js';
import type { StaffRole } from '../generated/prisma/enums.js';
import { formatCents } from '../menu/money.js';
import { type CustomerOrderStatus, decimalToCents } from './orders.types.js';

/** F15 staff order views (decisions D3-D5, human-approved 2026-12-24). */
export const ORDER_STATUSES = ['PENDING', 'PREPARING', 'READY', 'SERVED', 'CANCELLED'] as const;
export type OrderStatusName = CustomerOrderStatus;
export const ORDER_VIEWS = ['all', 'active', 'history'] as const;
export type OrderViewName = (typeof ORDER_VIEWS)[number];

/** F15 (D2): a phone keeps and asks for at most this many of its own orders. */
export const MAX_TRACKED_ORDERS = 10;

export const ORDERS_PAGE_SIZE = 25;
export const ORDERS_MAX_PAGE_SIZE = 100;
/** D4: kitchen and waiter history covers this many days. */
export const STAFF_HISTORY_DAYS = 7;

/**
 * What each role may list. A view missing here is refused for that role (deny by default); the first one listed is
 * used when the request names none.
 */
export const ROLE_VIEWS: Record<StaffRole, Partial<Record<OrderViewName, readonly OrderStatusName[]>>> = {
  OWNER: { all: ORDER_STATUSES },
  KITCHEN_STAFF: { history: ['SERVED', 'CANCELLED'] },
  WAITER: { active: ['PENDING', 'PREPARING', 'READY'], history: ['SERVED'] },
};

interface TableRef {
  number: number;
  label: string | null;
}

/** Kitchen and waiter rows: operational fields only - no prices, payment, stock, tokens or staff names. */
export interface StaffOrderView {
  id: string;
  orderNumber: number;
  status: OrderStatusName;
  table: TableRef;
  items: { name: string; quantity: number; instructions: string | null }[];
  createdAt: string;
  acceptedAt: string | null;
  readyAt: string | null;
  servedAt: string | null;
  cancelledAt: string | null;
  /** Waiter views only: this waiter served the order. */
  servedByMe?: boolean;
}

export interface OwnerOrderView {
  id: string;
  orderNumber: number;
  status: OrderStatusName;
  paymentStatus: 'UNPAID' | 'PAID';
  table: TableRef;
  itemCount: number;
  subtotal: string;
  createdAt: string;
}

export interface OwnerOrderDetail extends OwnerOrderView {
  items: { name: string; quantity: number; unitPrice: string; lineTotal: string; instructions: string | null }[];
  /** Steps that happened, in order. `by` is null for the guest who placed the order. */
  timeline: { status: OrderStatusName; at: string; by: string | null }[];
  cancelReason: string | null;
}

export interface OrderPage<T> {
  orders: T[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
}

const TABLE_SELECT = { select: { number: true, label: true } } as const;

/** Separate selects per role: values a role may not see are never read from the database. */
export const STAFF_ORDER_SELECT = {
  id: true,
  orderNumber: true,
  status: true,
  createdAt: true,
  acceptedAt: true,
  readyAt: true,
  servedAt: true,
  cancelledAt: true,
  servedById: true,
  table: TABLE_SELECT,
  items: { select: { id: true, nameSnapshot: true, quantity: true, instructions: true } },
} as const satisfies Prisma.OrderSelect;

export const OWNER_ORDER_SELECT = {
  id: true,
  orderNumber: true,
  status: true,
  paymentStatus: true,
  subtotal: true,
  createdAt: true,
  table: TABLE_SELECT,
  items: { select: { quantity: true } },
} as const satisfies Prisma.OrderSelect;

const NAME_SELECT = { select: { fullName: true } } as const;

export const OWNER_DETAIL_SELECT = {
  ...OWNER_ORDER_SELECT,
  acceptedAt: true,
  readyAt: true,
  servedAt: true,
  cancelledAt: true,
  cancelReason: true,
  acceptedBy: NAME_SELECT,
  readyBy: NAME_SELECT,
  servedBy: NAME_SELECT,
  cancelledBy: NAME_SELECT,
  items: { select: { id: true, nameSnapshot: true, unitPriceSnapshot: true, quantity: true, instructions: true } },
} as const satisfies Prisma.OrderSelect;

type StaffRow = Prisma.OrderGetPayload<{ select: typeof STAFF_ORDER_SELECT }>;
type OwnerRow = Prisma.OrderGetPayload<{ select: typeof OWNER_ORDER_SELECT }>;
type OwnerDetailRow = Prisma.OrderGetPayload<{ select: typeof OWNER_DETAIL_SELECT }>;

const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());
const byName = (a: { nameSnapshot: string; id: string }, b: { nameSnapshot: string; id: string }): number =>
  a.nameSnapshot.localeCompare(b.nameSnapshot) || a.id.localeCompare(b.id);

/** `waiterId` is set for waiters only and adds servedByMe. */
export function toStaffOrderView(row: StaffRow, waiterId: string | null): StaffOrderView {
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    status: row.status,
    table: { number: row.table.number, label: row.table.label },
    items: [...row.items]
      .sort(byName)
      .map((item) => ({ name: item.nameSnapshot, quantity: item.quantity, instructions: item.instructions })),
    createdAt: row.createdAt.toISOString(),
    acceptedAt: iso(row.acceptedAt),
    readyAt: iso(row.readyAt),
    servedAt: iso(row.servedAt),
    cancelledAt: iso(row.cancelledAt),
    ...(waiterId === null ? {} : { servedByMe: row.servedById === waiterId }),
  };
}

export function toOwnerOrderView(row: OwnerRow): OwnerOrderView {
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    status: row.status,
    paymentStatus: row.paymentStatus,
    table: { number: row.table.number, label: row.table.label },
    itemCount: row.items.reduce((sum, item) => sum + item.quantity, 0),
    subtotal: formatCents(decimalToCents(row.subtotal)),
    createdAt: row.createdAt.toISOString(),
  };
}

export function toOwnerOrderDetail(row: OwnerDetailRow): OwnerOrderDetail {
  const step = (status: OrderStatusName, at: Date | null, by: { fullName: string } | null) =>
    at === null ? [] : [{ status, at: at.toISOString(), by: by?.fullName ?? null }];
  return {
    ...toOwnerOrderView(row),
    items: [...row.items].sort(byName).map((item) => {
      const cents = decimalToCents(item.unitPriceSnapshot);
      return {
        name: item.nameSnapshot,
        quantity: item.quantity,
        unitPrice: formatCents(cents),
        lineTotal: formatCents(cents * BigInt(item.quantity)),
        instructions: item.instructions,
      };
    }),
    timeline: [
      ...step('PENDING', row.createdAt, null),
      ...step('PREPARING', row.acceptedAt, row.acceptedBy),
      ...step('READY', row.readyAt, row.readyBy),
      ...step('SERVED', row.servedAt, row.servedBy),
      ...step('CANCELLED', row.cancelledAt, row.cancelledBy),
    ],
    cancelReason: row.cancelReason,
  };
}
