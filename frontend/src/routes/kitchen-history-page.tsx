import { OrderHistory } from '../features/orders/order-history';

/** F15 kitchen history: SERVED and CANCELLED orders of the last 7 days. */
export function KitchenHistoryPage() {
  return (
    <OrderHistory
      eyebrow="Kitchen"
      title="Order History"
      description="Served and cancelled orders from the last 7 days, newest first."
      caption="Finished orders"
      empty="Served and cancelled orders from the last 7 days appear here."
    />
  );
}
