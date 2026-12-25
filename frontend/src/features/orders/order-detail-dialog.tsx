import { useState } from 'react';
import { Button } from '../../components/ui/button';
import { Dialog } from '../../components/ui/dialog';
import { ErrorState, Skeleton } from '../../components/ui/states';
import { StatusBadge } from '../../components/ui/status-badge';
import { orderErrorMessage } from '../kitchen/kitchen-shared';
import { formatPrice } from '../menu/money';
import { CancelOrderPanel } from './cancel-order-panel';
import { tableName } from './order-api';
import { type OrderStatus, STATUS_TEXT, STATUS_TONE } from './order-status';
import type { OwnerOrder } from './order-views-api';
import { useOrderDetail } from './use-order-views';

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const STEP: Record<OrderStatus, string> = {
  PENDING: 'Placed by the guest',
  PREPARING: 'Accepted by the kitchen',
  READY: 'Marked ready',
  SERVED: 'Served',
  CANCELLED: 'Cancelled',
};

/** Owner-only order detail: frozen prices and who did each step; F21 cancellation of PENDING orders. Payment is F16. */
export function OrderDetailDialog({ order, onClose }: { order: OwnerOrder | null; onClose: () => void }) {
  const detail = useOrderDetail(order?.id ?? null);
  const data = detail.data;
  // While a cancellation is being sent the dialog stays open until its outcome is known.
  const [busy, setBusy] = useState(false);
  const close = () => {
    if (!busy) onClose();
  };
  return (
    <Dialog
      open={order !== null}
      onClose={close}
      title={order === null ? '' : `Order #${String(order.orderNumber)}`}
      description={order === null ? '' : tableName(order.table)}
      footer={
        <Button variant="secondary" aria-disabled={busy} onClick={close}>
          Done
        </Button>
      }
    >
      {data === undefined ? (
        detail.isError ? (
          <ErrorState
            title="Order could not be loaded"
            message={orderErrorMessage(
              detail.error,
              'Please try again.',
              'Your account can no longer see these orders.',
            )}
            onRetry={() => void detail.refetch()}
          />
        ) : (
          <div aria-busy="true">
            <span className="sr-only" role="status">
              Loading order
            </span>
            <Skeleton className="h-40" />
          </div>
        )
      ) : (
        <div className="max-h-[60dvh] space-y-4 overflow-y-auto pr-1">
          <div className="flex flex-wrap gap-1.5">
            <StatusBadge tone={STATUS_TONE[data.status]}>{STATUS_TEXT[data.status]}</StatusBadge>
            <StatusBadge tone={data.paymentStatus === 'PAID' ? 'success' : 'warning'}>
              {data.paymentStatus === 'PAID' ? 'Paid' : 'Unpaid'}
            </StatusBadge>
          </div>
          <section aria-label="Dishes">
            <ul className="divide-y divide-line">
              {data.items.map((item, index) => (
                <li
                  key={`${item.name}-${String(index)}`}
                  className="flex items-start justify-between gap-4 py-2 text-[0.8125rem]"
                >
                  <span className="min-w-0 break-words">
                    <span className="font-medium">
                      {item.quantity} × {item.name}
                    </span>
                    <span className="block text-xs text-ink-muted">{formatPrice(item.unitPrice)} each</span>
                    {item.instructions === null ? null : (
                      <span className="block text-xs text-ink-muted italic">Note: {item.instructions}</span>
                    )}
                  </span>
                  <span className="shrink-0 tabular-nums">{formatPrice(item.lineTotal)}</span>
                </li>
              ))}
            </ul>
            <p className="flex justify-between border-t border-dashed border-line-strong pt-2.5 text-[0.9375rem] font-semibold">
              <span>Total</span>
              <span className="tabular-nums">{formatPrice(data.subtotal)}</span>
            </p>
          </section>
          <section aria-label="Order steps">
            <ol className="space-y-2.5 border-l-2 border-line pl-4">
              {data.timeline.map((step) => (
                <li
                  key={step.status}
                  className="relative text-[0.8125rem] before:absolute before:top-1.5 before:-left-[1.3125rem] before:size-2 before:rounded-full before:bg-brand-500 before:ring-2 before:ring-surface-raised"
                >
                  <p className="font-medium">
                    {STEP[step.status]}
                    {step.by === null ? '' : ` · ${step.by}`}
                  </p>
                  <time dateTime={step.at} className="text-xs text-ink-muted">
                    {dateTime.format(new Date(step.at))}
                  </time>
                </li>
              ))}
            </ol>
            {data.cancelReason === null ? null : <p className="mt-2.5 text-[0.8125rem]">Reason: {data.cancelReason}</p>}
          </section>
          <CancelOrderPanel
            key={data.id}
            orderId={data.id}
            orderNumber={data.orderNumber}
            pending={data.status === 'PENDING'}
            onBusyChange={setBusy}
          />
          {detail.isError ? (
            <p role="status" className="text-sm text-ink-muted">
              Could not refresh this order. Showing the last loaded details.
            </p>
          ) : null}
        </div>
      )}
    </Dialog>
  );
}
