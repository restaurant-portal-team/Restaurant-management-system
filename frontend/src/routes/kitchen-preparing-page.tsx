import { KitchenActionButton, KitchenOrderCard } from '../features/kitchen/kitchen-order-card';
import { KitchenOrderList } from '../features/kitchen/kitchen-order-list';
import { useKitchenAction } from '../features/kitchen/kitchen-shared';
import { useMarkReady } from '../features/kitchen/use-kitchen';

/**
 * F13 Preparing Orders. PREPARING orders, longest cooking first. "Mark ready" calls POST /orders/:id/mark-ready
 * (PREPARING -> READY, no stock change). Any cook may mark any order (D3); there is no undo (D6).
 */
export function KitchenPreparingPage() {
  const action = useKitchenAction(useMarkReady(), {
    done: (n) => `Order #${String(n)} is ready to serve.`,
    failed: (n) => `Order #${String(n)} could not be marked ready. Please try again.`,
  });
  return (
    <KitchenOrderList
      status="PREPARING"
      title="Preparing Orders"
      description="Orders being cooked now, longest first. Mark an order ready when all its dishes are done."
      listLabel="Preparing orders"
      empty={{
        icon: 'clock',
        title: 'Nothing is cooking',
        description: 'Orders you accept from New Orders appear here.',
      }}
      notice={action.notice}
      problem={action.problem}
      onDismiss={action.dismiss}
      headingRef={action.listHeading}
      renderOrder={(order, now) => (
        <KitchenOrderCard
          key={order.id}
          order={order}
          now={now}
          badge={{ tone: 'neutral', text: 'Preparing' }}
          timing={{ label: 'Started', since: order.acceptedAt ?? order.createdAt, verb: 'cooking' }}
        >
          <KitchenActionButton
            label="Mark ready"
            busyLabel="Saving"
            ariaLabel={`Mark order #${String(order.orderNumber)} ready`}
            icon="checkCircle"
            busy={action.busyId === order.id}
            onAction={() => {
              action.run(order);
            }}
          />
        </KitchenOrderCard>
      )}
    />
  );
}
