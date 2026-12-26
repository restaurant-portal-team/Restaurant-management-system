import type { ImageUrlOf } from '../kitchen/kitchen.types.js';

/** F14 waiter view of a READY order: operational fields only - no prices, payment, stock, tokens or staff identity. */
export interface WaiterOrderView {
  id: string;
  orderNumber: number;
  status: 'READY' | 'SERVED';
  table: { number: number; label: string | null };
  /** imageUrl (Maintenance Phase 3): published dish image for a lazy thumbnail, or null. */
  items: { name: string; quantity: number; instructions: string | null; imageUrl: string | null }[];
  readyAt: string | null;
}

export interface ReadyOrdersResult {
  orders: WaiterOrderView[];
  /** True when more READY orders exist than this response holds, so the page can say so (never hidden silently). */
  hasMore: boolean;
}

export interface MarkServedResult {
  order: WaiterOrderView;
  /** True when this waiter had already served the order (retry); nothing was changed. */
  replayed: boolean;
}

export const WAITER_READY_LIMIT = 100;

export const WAITER_ORDER_SELECT = {
  id: true,
  orderNumber: true,
  status: true,
  readyAt: true,
  table: { select: { number: true, label: true } },
  // Maintenance Phase 3 (D5): the dish's CURRENT image for a compact thumbnail; the name stays the order-time snapshot.
  items: {
    select: { nameSnapshot: true, quantity: true, instructions: true, createdAt: true, menuItem: { select: { imageKey: true } } },
  },
} as const;

export interface WaiterOrderRow {
  id: string;
  orderNumber: number;
  status: 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';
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

export function toWaiterOrderView(row: WaiterOrderRow, imageUrl: ImageUrlOf = () => null): WaiterOrderView {
  if (row.status !== 'READY' && row.status !== 'SERVED') throw new Error('Unexpected order status in the waiter view.');
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    status: row.status,
    table: { number: row.table.number, label: row.table.label },
    items: [...row.items]
      .sort((a, b) => a.nameSnapshot.localeCompare(b.nameSnapshot) || a.createdAt.getTime() - b.createdAt.getTime())
      .map((item) => ({
        name: item.nameSnapshot,
        quantity: item.quantity,
        instructions: item.instructions,
        imageUrl: imageUrl(item.menuItem?.imageKey),
      })),
    readyAt: row.readyAt === null ? null : row.readyAt.toISOString(),
  };
}
