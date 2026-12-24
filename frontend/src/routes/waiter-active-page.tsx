import { KitchenOrderCard } from '../features/kitchen/kitchen-order-card';
import { orderErrorMessage } from '../features/kitchen/kitchen-shared';
import { LoadMore } from '../features/orders/load-more';
import { OrderListFrame } from '../features/orders/order-list-frame';
import { STATUS_TEXT, STATUS_TONE } from '../features/orders/order-status';
import type { StaffOrder } from '../features/orders/order-views-api';
import { useStaffOrders } from '../features/orders/use-order-views';

const waiterErrorMessage = (error: unknown, fallback: string) =>
  orderErrorMessage(error, fallback, 'Your account can no longer see these orders.');

function timing(order: StaffOrder) {
  if (order.status === 'READY')
    return { label: 'Ready since', since: order.readyAt ?? order.createdAt, verb: 'waiting' };
  if (order.status === 'PREPARING') {
    return { label: 'Started', since: order.acceptedAt ?? order.createdAt, verb: 'cooking' };
  }
  return { label: 'Placed', since: order.createdAt, verb: 'waiting' };
}

/** F15 waiter overview of unfinished orders, oldest first. Read only: serving stays on Ready to Serve (F14). */
export function WaiterActivePage() {
  const query = useStaffOrders('active');
  const orders = query.data?.pages.flatMap((page) => page.orders);
  return (
    <div className="space-y-8">
      <OrderListFrame
        eyebrow="Waiter"
        title="Active Orders"
        description="Every order that has not been served yet, oldest first. Serve finished orders from Ready to Serve."
        listLabel="Active orders"
        empty={{ icon: 'orders', title: 'No active orders', description: 'New table orders appear here.' }}
        queue={{
          orders,
          error: query.error,
          isPending: query.isPending,
          isError: query.isError,
          isFetching: query.isFetching,
          refetch: () => {
            void query.refetch();
          },
        }}
        errorMessage={waiterErrorMessage}
        {...(query.hasNextPage && { countText: `${String(orders?.length ?? 0)}+` })}
        renderOrder={(order, now) => (
          <KitchenOrderCard
            key={order.id}
            order={order}
            now={now}
            prominentTable
            badge={{ tone: STATUS_TONE[order.status], text: STATUS_TEXT[order.status] }}
            timing={timing(order)}
          />
        )}
      />
      <LoadMore query={query} />
    </div>
  );
}
