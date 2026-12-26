import type { Prisma } from '../generated/prisma/client.js';
import { formatCents } from '../menu/money.js';
import { type CustomerOrderStatus, decimalToCents } from '../orders/orders.types.js';

/** F16 billing (decisions D1-D8, human-approved 2026-12-24). Amounts are exact: decimal strings and BigInt cents. */
export const BILLING_PAGE_SIZE = 25;
export const BILLING_MAX_PAGE_SIZE = 100;
export const DISCOUNT_REASON_MAX = 300;
export const PAYMENT_STATES = ['UNPAID', 'PAID'] as const;
export type PaymentState = (typeof PAYMENT_STATES)[number];

interface TableRef {
  number: number;
  label: string | null;
}

export interface BillingOrderView {
  id: string;
  orderNumber: number;
  paymentStatus: PaymentState;
  table: TableRef;
  itemCount: number;
  subtotal: string;
  servedAt: string | null;
  payment: { discount: string; total: string; paidAt: string } | null;
}

export interface BillingPage {
  orders: BillingOrderView[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
}

export interface BillView {
  id: string;
  orderNumber: number;
  status: CustomerOrderStatus;
  paymentStatus: PaymentState;
  /** The order can be paid now: SERVED and UNPAID (D2). */
  payable: boolean;
  table: TableRef;
  items: { name: string; quantity: number; unitPrice: string; lineTotal: string }[];
  subtotal: string;
  createdAt: string;
  servedAt: string | null;
  payment: {
    method: 'CASH';
    discount: string;
    discountReason: string | null;
    total: string;
    paidAt: string;
    recordedBy: string;
  } | null;
}

export interface RecordPaymentResult {
  bill: BillView;
  /** True when this owner had already recorded exactly this payment; nothing was written. */
  replayed: boolean;
}

const TABLE_SELECT = { select: { number: true, label: true } } as const;

export const BILLING_ORDER_SELECT = {
  id: true,
  orderNumber: true,
  paymentStatus: true,
  subtotal: true,
  servedAt: true,
  table: TABLE_SELECT,
  items: { select: { quantity: true } },
  payment: { select: { discountAmount: true, totalAmount: true, paidAt: true } },
} as const satisfies Prisma.OrderSelect;

export const BILL_SELECT = {
  id: true,
  orderNumber: true,
  status: true,
  paymentStatus: true,
  subtotal: true,
  createdAt: true,
  servedAt: true,
  table: TABLE_SELECT,
  items: { select: { id: true, nameSnapshot: true, unitPriceSnapshot: true, quantity: true } },
  payment: {
    select: {
      method: true,
      discountAmount: true,
      totalAmount: true,
      note: true,
      paidAt: true,
      recordedBy: { select: { fullName: true } },
    },
  },
} as const satisfies Prisma.OrderSelect;

type ListRow = Prisma.OrderGetPayload<{ select: typeof BILLING_ORDER_SELECT }>;
type BillRow = Prisma.OrderGetPayload<{ select: typeof BILL_SELECT }>;
type Money = Parameters<typeof decimalToCents>[0];

const money = (value: Money): string => formatCents(decimalToCents(value));

export function toBillingOrderView(row: ListRow): BillingOrderView {
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    paymentStatus: row.paymentStatus,
    table: { number: row.table.number, label: row.table.label },
    itemCount: row.items.reduce((sum, item) => sum + item.quantity, 0),
    subtotal: money(row.subtotal),
    servedAt: row.servedAt?.toISOString() ?? null,
    payment:
      row.payment === null
        ? null
        : {
            discount: money(row.payment.discountAmount),
            total: money(row.payment.totalAmount),
            paidAt: row.payment.paidAt.toISOString(),
          },
  };
}

/** The frozen order-time prices, never the current menu prices. */
export function itemsTotalCents(items: { unitPriceSnapshot: Money; quantity: number }[]): bigint {
  return items.reduce((sum, item) => sum + decimalToCents(item.unitPriceSnapshot) * BigInt(item.quantity), 0n);
}

export function toBillView(row: BillRow): BillView {
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    status: row.status,
    paymentStatus: row.paymentStatus,
    payable: row.status === 'SERVED' && row.paymentStatus === 'UNPAID',
    table: { number: row.table.number, label: row.table.label },
    items: [...row.items]
      .sort((a, b) => a.nameSnapshot.localeCompare(b.nameSnapshot) || a.id.localeCompare(b.id))
      .map((item) => ({
        name: item.nameSnapshot,
        quantity: item.quantity,
        unitPrice: money(item.unitPriceSnapshot),
        lineTotal: formatCents(itemsTotalCents([item])),
      })),
    subtotal: money(row.subtotal),
    createdAt: row.createdAt.toISOString(),
    servedAt: row.servedAt?.toISOString() ?? null,
    payment:
      row.payment === null
        ? null
        : {
            method: row.payment.method,
            discount: money(row.payment.discountAmount),
            discountReason: row.payment.note,
            total: money(row.payment.totalAmount),
            paidAt: row.payment.paidAt.toISOString(),
            recordedBy: row.payment.recordedBy.fullName,
          },
  };
}
