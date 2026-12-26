import { decimalToThousandths } from '../ingredients/quantity.js';

/** Decision D7: kitchen view of an order - no prices, totals, payment state, token hash or staff ids. */
export interface KitchenOrderView {
  id: string;
  orderNumber: number;
  status: 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';
  table: { number: number; label: string | null };
  /** imageUrl (Maintenance Phase 3): published dish image for a lazy thumbnail, or null. */
  items: { name: string; quantity: number; instructions: string | null; imageUrl: string | null }[];
  createdAt: string;
  acceptedAt: string | null;
  readyAt: string | null;
}

export interface StartPreparingResult {
  order: KitchenOrderView;
  /** Decision D5: true when this cook had already accepted the order (retry); nothing was deducted again. */
  replayed: boolean;
}

export interface MarkReadyResult {
  order: KitchenOrderView;
  /** F13 decision D4: true when this cook had already marked the order ready (retry); nothing was changed. */
  replayed: boolean;
}

/** The kitchen's active lists (F13). SERVED and CANCELLED orders are never listed here. */
export const KITCHEN_QUEUE_STATUSES = ['PENDING', 'PREPARING', 'READY'] as const;
export type KitchenQueueStatus = (typeof KITCHEN_QUEUE_STATUSES)[number];

/** At most this many orders per kitchen list response (F11 caps PENDING orders per table, so it stays small). */
export const KITCHEN_QUEUE_LIMIT = 100;

export const KITCHEN_ORDER_SELECT = {
  id: true,
  orderNumber: true,
  status: true,
  createdAt: true,
  acceptedAt: true,
  readyAt: true,
  table: { select: { number: true, label: true } },
  // Maintenance Phase 3 (D5): the dish's CURRENT image for a compact thumbnail; the name stays the order-time snapshot.
  items: {
    select: { nameSnapshot: true, quantity: true, instructions: true, createdAt: true, menuItem: { select: { imageKey: true } } },
  },
} as const;

export interface KitchenOrderRow {
  id: string;
  orderNumber: number;
  status: KitchenOrderView['status'];
  createdAt: Date;
  acceptedAt: Date | null;
  readyAt: Date | null;
  table: { number: number; label: string | null };
  items: {
    nameSnapshot: string;
    quantity: number;
    instructions: string | null;
    createdAt: Date;
    menuItem?: { imageKey: string | null } | null;
  }[];
}

/** Builds a dish image URL from a stored key (null when absent or image management is disabled). */
export type ImageUrlOf = (key: string | null | undefined) => string | null;
const noImages: ImageUrlOf = () => null;

export function toKitchenOrderView(row: KitchenOrderRow, imageUrl: ImageUrlOf = noImages): KitchenOrderView {
  const items = [...row.items]
    .sort((a, b) => a.nameSnapshot.localeCompare(b.nameSnapshot) || a.createdAt.getTime() - b.createdAt.getTime())
    .map((item) => ({
      name: item.nameSnapshot,
      quantity: item.quantity,
      instructions: item.instructions,
      imageUrl: imageUrl(item.menuItem?.imageKey),
    }));
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    status: row.status,
    table: { number: row.table.number, label: row.table.label },
    items,
    createdAt: row.createdAt.toISOString(),
    acceptedAt: row.acceptedAt === null ? null : row.acceptedAt.toISOString(),
    readyAt: row.readyAt === null ? null : row.readyAt.toISOString(),
  };
}

const UNIT_TEXT = { G: 'g', ML: 'ml', PCS: 'pcs' } as const;

/** "2401" / "6.5" style text for thousandths plus the unit, for staff-facing shortage messages. */
export function quantityText(thousandths: bigint, unit: keyof typeof UNIT_TEXT): string {
  const whole = thousandths / 1000n;
  const fraction = (thousandths % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${grouped}${fraction === '' ? '' : `.${fraction}`} ${UNIT_TEXT[unit]}`;
}

export { decimalToThousandths };
