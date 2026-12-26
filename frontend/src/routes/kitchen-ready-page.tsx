import { KitchenOrderCard } from '../features/kitchen/kitchen-order-card';
import { KitchenOrderList } from '../features/kitchen/kitchen-order-list';

/** F13 Ready Orders: read-only for the kitchen (requirements section 5). Orders leave the list once served (F14). */
export function KitchenReadyPage() {
  return (
    <KitchenOrderList
      status="READY"
      title="Ready Orders"
      description="Finished orders waiting to be served, longest waiting first. They leave this list once a waiter serves them."
      listLabel="Ready orders"
      empty={{
        icon: 'checkCircle',
        title: 'No orders are ready',
        description: 'Orders you mark ready appear here until they are served.',
      }}
      renderOrder={(order, now) => (
        <KitchenOrderCard
          key={order.id}
          order={order}
          now={now}
          badge={{ tone: 'success', text: 'Ready' }}
          timing={{ label: 'Ready since', since: order.readyAt ?? order.createdAt, verb: 'waiting' }}
        />
      )}
    />
  );
}
