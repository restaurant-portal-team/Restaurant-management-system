import type { StatusTone } from '../../components/ui/status-badge';

export const ORDER_STATUSES = ['PENDING', 'PREPARING', 'READY', 'SERVED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const isOrderStatus = (value: unknown): value is OrderStatus =>
  (ORDER_STATUSES as readonly unknown[]).includes(value);

/** One wording and colour per status for every staff page. Text always accompanies the colour. */
export const STATUS_TEXT: Record<OrderStatus, string> = {
  PENDING: 'Waiting for kitchen',
  PREPARING: 'Preparing',
  READY: 'Ready',
  SERVED: 'Served',
  CANCELLED: 'Cancelled',
};
export const STATUS_TONE: Record<OrderStatus, StatusTone> = {
  PENDING: 'neutral',
  PREPARING: 'warning',
  READY: 'success',
  SERVED: 'inactive',
  CANCELLED: 'danger',
};
