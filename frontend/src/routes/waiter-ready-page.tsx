import { useEffect, useRef, useState } from 'react';
import { Button } from '../components/ui/button';
import { Icon } from '../components/ui/icon';
import { kitchenTableName } from '../features/kitchen/kitchen-api';
import { KitchenOrderCard } from '../features/kitchen/kitchen-order-card';
import { orderErrorMessage } from '../features/kitchen/kitchen-shared';
import { OrderListFrame } from '../features/orders/order-list-frame';
import { ConfirmServedDialog, type ServeProblem } from '../features/waiter/confirm-served-dialog';
import { useMarkServed, useReadyOrders } from '../features/waiter/use-waiter';
import { isUnknownOutcome, type WaiterOrder } from '../features/waiter/waiter-api';
import { ApiError } from '../lib/api-client';

const waiterErrorMessage = (error: unknown, fallback: string) =>
  orderErrorMessage(error, fallback, 'Your account can no longer serve orders.');

/** The server did not apply the request and the same request may work in a moment. */
const canRetry = (error: unknown) => error instanceof ApiError && (error.status === 503 || error.status === 429);

/**
 * F14 Ready to Serve. READY orders from /api/v1/waiter/ready-orders, longest waiting first. Serving needs a
 * confirmation (no undo) and calls POST /orders/:id/mark-served; the server enforces WAITER only and one transition.
 */
export function WaiterReadyPage() {
  const queue = useReadyOrders();
  const serve = useMarkServed();
  const [target, setTarget] = useState<WaiterOrder | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogProblem, setDialogProblem] = useState<ServeProblem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const sending = useRef(false);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const dialogWasOpen = useRef(false);

  // Runs after the dialog has closed and tried to return focus to the card's button. If that card is gone, focus the
  // list instead of leaving keyboard users on <body>.
  useEffect(() => {
    if (target !== null) dialogWasOpen.current = true;
    else if (dialogWasOpen.current) {
      dialogWasOpen.current = false;
      if (document.activeElement === null || document.activeElement === document.body) listHeading.current?.focus();
    }
  }, [target]);

  function close() {
    setTarget(null);
    setDialogProblem(null);
  }

  function confirm(order: WaiterOrder) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setDialogProblem(null);
    serve.mutate(order.id, {
      onSuccess: () => {
        close();
        setNotice(`Order #${String(order.orderNumber)} was served to ${kitchenTableName(order.table)}.`);
      },
      onError: (error) => {
        const number = String(order.orderNumber);
        if (isUnknownOutcome(error)) {
          setDialogProblem({
            kind: 'unknown',
            text: `We could not confirm whether order #${number} was served, because the server did not answer. You can safely try again: an order is never served twice.`,
          });
        } else if (canRetry(error)) {
          setDialogProblem({
            kind: 'failed',
            text: waiterErrorMessage(error, `Order #${number} was not served. Please try again.`),
          });
        } else {
          // Definite refusal (e.g. another waiter served it): the refreshed list is the truth.
          close();
          setProblem(waiterErrorMessage(error, `Order #${number} was not served.`));
        }
      },
      onSettled: () => {
        sending.current = false;
        setBusy(false);
      },
    });
  }

  const hasMore = queue.data?.hasMore === true;
  return (
    <>
      <OrderListFrame
        eyebrow="Waiter"
        title="Ready to Serve"
        description="Finished orders waiting for a waiter, longest waiting first."
        listLabel="Ready to serve"
        empty={{
          icon: 'tray',
          title: 'Nothing to serve',
          description: 'Orders appear here when the kitchen marks them ready.',
        }}
        queue={{
          orders: queue.data?.orders,
          error: queue.error,
          isPending: queue.isPending,
          isError: queue.isError,
          isFetching: queue.isFetching,
          refetch: () => {
            void queue.refetch();
          },
        }}
        errorMessage={waiterErrorMessage}
        notice={notice}
        problem={problem}
        onDismiss={() => {
          setProblem(null);
        }}
        headingRef={listHeading}
        {...(hasMore && {
          countText: `${String(queue.data?.orders.length ?? 0)}+`,
          banner: (
            <p className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/8 px-3 py-2.5 text-[0.8125rem]">
              <Icon name="alert" className="mt-0.5 size-4 shrink-0 text-warning" />
              More orders are ready than this list can show. These have waited the longest; the others appear as these
              are served.
            </p>
          ),
        })}
        renderOrder={(order, now) => {
          const late = now - Date.parse(order.readyAt) >= 10 * 60_000;
          return (
            <KitchenOrderCard
              key={order.id}
              order={order}
              now={now}
              prominentTable
              badge={{ tone: late ? 'danger' : 'success', text: 'Ready' }}
              timing={{ label: 'Ready since', since: order.readyAt, verb: 'waiting', late }}
            >
              <Button
                className="min-h-12 w-full"
                aria-haspopup="dialog"
                aria-label={`Mark order #${String(order.orderNumber)} served`}
                onClick={() => {
                  setNotice(null);
                  setProblem(null);
                  setTarget(order);
                }}
              >
                <Icon name="tray" className="size-4" />
                Mark served
              </Button>
            </KitchenOrderCard>
          );
        }}
      />
      <ConfirmServedDialog
        order={target}
        busy={busy}
        problem={dialogProblem}
        onCancel={close}
        onConfirm={() => {
          if (target !== null) confirm(target);
        }}
      />
    </>
  );
}
