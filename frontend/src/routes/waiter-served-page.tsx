import { OrderHistory } from '../features/orders/order-history';

/** F15 waiter history: SERVED orders of the last 7 days (moved here from F14). */
export function WaiterServedPage() {
  return (
    <OrderHistory
      eyebrow="Waiter"
      title="Served Orders"
      description="Orders served in the last 7 days, newest first."
      caption="Served orders"
      empty="Orders appear here after a waiter marks them served."
      showServedByMe
    />
  );
}
