import { useRef } from 'react';
import { Link } from 'react-router';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { Icon } from '../components/ui/icon';
import { PageHeader } from '../components/ui/page-header';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/states';
import { formatPrice } from '../features/menu/money';
import { type PlacedOrder, tableName } from '../features/orders/order-api';
import { isOrderStatus, type OrderStatus } from '../features/orders/order-status';
import { trackedOrders } from '../features/orders/tracked-orders';
import { useMyOrders } from '../features/orders/use-order-views';
import { ApiError } from '../lib/api-client';
import { cn } from '../lib/cn';

const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const STEPS = [
  { status: 'PENDING', label: 'Received' },
  { status: 'PREPARING', label: 'Preparing' },
  { status: 'READY', label: 'Ready' },
  { status: 'SERVED', label: 'Served' },
] as const satisfies { status: OrderStatus; label: string }[];
const MESSAGE: Record<OrderStatus, string> = {
  PENDING: 'We have your order. The kitchen will start it soon.',
  PREPARING: 'The kitchen is preparing your food.',
  READY: 'Your food is ready and on its way to your table.',
  SERVED: 'Served. Enjoy your meal!',
  CANCELLED: 'This order was cancelled. Please ask our staff if you need help.',
};

function Progress({ status }: { status: OrderStatus }) {
  if (status === 'CANCELLED') return null;
  const current = STEPS.findIndex((step) => step.status === status);
  return (
    <ol aria-label="Order progress" className="mt-5 grid grid-cols-4 gap-2">
      {STEPS.map((step, index) => {
        const done = index <= current;
        return (
          <li key={step.status} aria-current={index === current ? 'step' : undefined} className="text-center text-xs">
            <span
              aria-hidden="true"
              className={cn('block h-1.5 rounded-full transition-colors', done ? 'bg-brand-600' : 'bg-line')}
            />
            <span className={cn('mt-2 block', index === current ? 'font-semibold' : 'text-ink-muted')}>
              {step.label}
              {done && index < current ? <span className="sr-only"> (done)</span> : null}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function OrderCard({ order, onRemove }: { order: PlacedOrder; onRemove: () => void }) {
  const status = isOrderStatus(order.status) ? order.status : null;
  const titleId = `my-order-${String(order.orderNumber)}`;
  return (
    <li className="motion-safe:animate-fade-up">
      <Card role="region" aria-labelledby={titleId} className="p-4 sm:p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id={titleId} className="text-base font-semibold">
            Order #{order.orderNumber}
          </h2>
          <p className="text-[0.8125rem] text-ink-muted">
            {tableName(order.table)} · <time dateTime={order.createdAt}>{time.format(new Date(order.createdAt))}</time>
          </p>
        </div>
        {status === null ? null : (
          <>
            <p role="status" className={cn('mt-1.5 text-sm font-medium', status === 'CANCELLED' && 'text-danger')}>
              {MESSAGE[status]}
            </p>
            <Progress status={status} />
          </>
        )}
        <ul aria-label={`Dishes in order #${String(order.orderNumber)}`} className="mt-4 divide-y divide-line text-[0.8125rem]">
          {order.items.map((item, index) => (
            <li key={`${item.name}-${String(index)}`} className="flex justify-between gap-4 py-2">
              <span className="min-w-0 break-words">
                {item.quantity} × {item.name}
                {item.instructions === null ? null : (
                  <span className="block text-ink-muted">Note: {item.instructions}</span>
                )}
              </span>
              <span className="shrink-0 tabular-nums">{formatPrice(item.lineTotal)}</span>
            </li>
          ))}
        </ul>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
          <p className="font-semibold">
            Total <span className="tabular-nums">{formatPrice(order.subtotal)}</span>
          </p>
          <Button
            variant="ghost"
            className="min-h-11 text-ink-muted"
            aria-label={`Remove order #${String(order.orderNumber)} from this phone`}
            onClick={onRemove}
          >
            Remove from this phone
          </Button>
        </div>
      </Card>
    </li>
  );
}

/**
 * F15 guest order status. Shows only orders whose tracking token this phone holds (D2); the server returns nothing for
 * any other order. Removing an entry forgets it on this phone and never changes the order itself.
 */
export function MyOrdersPage() {
  const { tracked, query } = useMyOrders();
  const heading = useRef<HTMLHeadingElement>(null);
  const known = new Set(tracked.map((entry) => entry.orderNumber));
  const orders = query.data?.filter((order) => known.has(order.orderNumber));

  return (
    <div>
      <PageHeader
        eyebrow="Order status"
        title="My Orders"
        description="Orders placed from this phone in the last 12 hours."
        actions={
          tracked.length === 0 ? null : (
            <Button variant="secondary" size="lg" disabled={query.isFetching} onClick={() => void query.refetch()}>
              <Icon name="refresh" className={cn('size-4', query.isFetching && 'motion-safe:animate-spin')} />
              Refresh
            </Button>
          )
        }
      />
      <h2 ref={heading} tabIndex={-1} className="sr-only">
        Orders on this phone ({orders?.length ?? 0})
      </h2>
      <div className="mt-8 space-y-4">
        {tracked.length > 0 && query.isPending ? (
          <div aria-busy="true">
            <span className="sr-only" role="status">
              Loading your orders
            </span>
            <Skeleton className="h-64" />
          </div>
        ) : tracked.length > 0 && orders === undefined ? (
          <ErrorState
            title="Your orders could not be loaded"
            message={
              query.error instanceof ApiError && query.error.status === 429
                ? 'Too many requests. Please wait a moment and try again.'
                : 'Your order is safe with the restaurant. Please check your connection and try again.'
            }
            onRetry={() => void query.refetch()}
          />
        ) : orders === undefined || orders.length === 0 ? (
          <EmptyState
            icon="orders"
            title="No orders on this phone"
            description="After you order from your table, you can follow it here."
            action={
              <Link to="/menu" className="inline-flex min-h-11 items-center font-semibold text-brand-700 underline dark:text-brand-300">
                Browse the menu
              </Link>
            }
          />
        ) : (
          <>
            <ul className="space-y-4">
              {orders.map((order) => (
                <OrderCard
                  key={order.orderNumber}
                  order={order}
                  onRemove={() => {
                    trackedOrders.remove(order.orderNumber);
                    // The button leaves with its card: keep keyboard focus on the list.
                    heading.current?.focus();
                  }}
                />
              ))}
            </ul>
            <p className="text-sm text-ink-muted" role={query.isError ? 'status' : undefined}>
              {query.isError
                ? 'We could not refresh right now. Showing the last known status.'
                : 'Updates every 10 seconds. Removing an order here does not cancel it.'}
            </p>
          </>
        )}
      </div>
    </div>
  );
}
