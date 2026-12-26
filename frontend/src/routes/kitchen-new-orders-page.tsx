import { KitchenActionButton, KitchenOrderCard } from '../features/kitchen/kitchen-order-card';
import { KitchenOrderList } from '../features/kitchen/kitchen-order-list';
import { useKitchenAction } from '../features/kitchen/kitchen-shared';
import { useStartPreparing } from '../features/kitchen/use-kitchen';

/**
 * F12 Kitchen New Orders. PENDING orders from /api/v1/kitchen/orders (polled every 10 s, D8). Accepting calls
 * POST /orders/:id/start-preparing; the server checks and deducts stock atomically and enforces KITCHEN_STAFF only.
 */
export function KitchenNewOrdersPage() {
  const action = useKitchenAction(useStartPreparing(), {
    done: (n) => `Order #${String(n)} is now preparing.`,
    failed: (n) => `Order #${String(n)} could not be started. Please try again.`,
  });
  return (
    <KitchenOrderList
      status="PENDING"
      title="New Orders"
      description="Orders waiting for the kitchen, oldest first. Accepting an order takes its ingredients from stock and moves it to Preparing."
      listLabel="Waiting orders"
      empty={{
        icon: 'flame',
        title: 'No new orders',
        description: 'New orders from the tables appear here automatically.',
      }}
      notice={action.notice}
      problem={action.problem}
      onDismiss={action.dismiss}
      headingRef={action.listHeading}
      renderOrder={(order, now) => {
        const late = now - Date.parse(order.createdAt) >= 15 * 60_000;
        return (
          <KitchenOrderCard
            key={order.id}
            order={order}
            now={now}
            badge={{ tone: late ? 'danger' : 'warning', text: 'Waiting' }}
            timing={{ label: 'Placed', since: order.createdAt, verb: 'waiting', late }}
          >
            <KitchenActionButton
              label="Accept & start preparing"
              busyLabel="Starting"
              ariaLabel={`Accept order #${String(order.orderNumber)} and start preparing`}
              icon="flame"
              busy={action.busyId === order.id}
              onAction={() => {
                action.run(order);
              }}
            />
          </KitchenOrderCard>
        );
      }}
    />
  );
}
