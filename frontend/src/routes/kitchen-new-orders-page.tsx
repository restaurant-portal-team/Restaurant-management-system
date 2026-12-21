import { useEffect, useRef, useState } from 'react';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { Icon } from '../components/ui/icon';
import { PageHeader } from '../components/ui/page-header';
import { Spinner } from '../components/ui/spinner';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/states';
import { StatusBadge } from '../components/ui/status-badge';
import { type KitchenOrder, kitchenTableName, waitingText } from '../features/kitchen/kitchen-api';
import { useKitchenQueue, useStartPreparing } from '../features/kitchen/use-kitchen';
import { ApiError } from '../lib/api-client';
import { cn } from '../lib/cn';

const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.status === null) return error.message;
    if (error.status === 401) return 'Your session has ended. Please sign in again.';
    if (error.status === 403) return 'Your account can no longer accept orders.';
    if (error.status === 429) return 'Too many requests. Please wait a moment and try again.';
    if (error.message !== 'The request failed.') return error.message;
  }
  return fallback;
}

/** Re-renders every 30 s so "waiting" times stay current between polls. */
function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, intervalMs);
    return () => {
      window.clearInterval(timer);
    };
  }, [intervalMs]);
  return now;
}

interface OrderCardProps {
  order: KitchenOrder;
  now: number;
  busy: boolean;
  onAccept: (order: KitchenOrder) => void;
}

function OrderCard({ order, now, busy, onAccept }: OrderCardProps) {
  const titleId = `kitchen-order-${order.id}`;
  const minutes = (now - Date.parse(order.createdAt)) / 60_000;
  return (
    <li className="animate-fade-up">
      <Card className="flex h-full flex-col gap-4 p-5" aria-labelledby={titleId} role="region">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 id={titleId} className="font-display text-xl font-semibold tracking-tight">
              Order #{order.orderNumber}
            </h3>
            <p className="mt-1 flex items-center gap-1.5 text-sm text-ink-muted">
              <Icon name="table" className="size-4" />
              {kitchenTableName(order.table)}
            </p>
          </div>
          <StatusBadge tone={minutes >= 15 ? 'danger' : 'warning'}>Waiting</StatusBadge>
        </div>

        <p className="flex items-center gap-1.5 text-sm text-ink-muted">
          <Icon name="clock" className="size-4" />
          <span>
            Placed <time dateTime={order.createdAt}>{timeFormat.format(new Date(order.createdAt))}</time>
            {' · '}
            <span className={cn(minutes >= 15 && 'font-medium text-danger')}>
              waiting {waitingText(order.createdAt, now)}
            </span>
          </span>
        </p>

        <ul aria-label={`Dishes in order #${String(order.orderNumber)}`} className="flex-1 space-y-2">
          {order.items.map((item, index) => (
            <li key={`${item.name}-${String(index)}`} className="rounded-xl bg-surface-sunken px-3 py-2">
              <p className="flex items-baseline gap-2">
                <span className="min-w-8 font-display text-lg font-semibold text-brand">{item.quantity}×</span>
                <span className="font-medium">{item.name}</span>
              </p>
              {item.instructions !== null && (
                <p className="mt-1 ml-10 text-sm break-words text-ink-muted italic">Note: {item.instructions}</p>
              )}
            </li>
          ))}
        </ul>

        <Button
          // aria-disabled (not disabled) while busy: a disabled button drops keyboard focus to <body>.
          aria-disabled={busy}
          className={cn('w-full', busy && 'cursor-wait opacity-80')}
          aria-label={`Accept order #${String(order.orderNumber)} and start preparing`}
          onClick={() => {
            if (!busy) onAccept(order);
          }}
        >
          {busy ? <Spinner className="size-4" label="Starting" /> : <Icon name="flame" className="size-4" />}
          {busy ? 'Starting…' : 'Accept & start preparing'}
        </Button>
      </Card>
    </li>
  );
}

/**
 * F12 Kitchen New Orders. PENDING orders from /api/v1/kitchen/orders (polled every 10 s, D8). Accepting calls
 * POST /orders/:id/start-preparing; the server checks and deducts stock atomically and enforces KITCHEN_STAFF only.
 */
export function KitchenNewOrdersPage() {
  const queue = useKitchenQueue();
  const accept = useStartPreparing();
  const now = useNow();
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);

  const orders = queue.data ?? [];
  const busyId = accept.isPending ? accept.variables : null;

  function onAccept(order: KitchenOrder) {
    setNotice(null);
    setProblem(null);
    accept.mutate(order.id, {
      onSuccess: () => {
        setNotice(`Order #${String(order.orderNumber)} is now preparing.`);
        // The accepted card leaves the list: keep keyboard focus on the list instead of <body>.
        listHeading.current?.focus();
      },
      onError: (error) => {
        setProblem(errorMessage(error, `Order #${String(order.orderNumber)} could not be started. Please try again.`));
      },
    });
  }

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Kitchen"
        title="New Orders"
        description="Orders waiting for the kitchen, oldest first. Accepting an order takes its ingredients from stock and moves it to Preparing."
        actions={
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-2 text-sm text-ink-muted">
              <span aria-hidden="true" className="size-2 rounded-full bg-success animate-pulse-dot" />
              Updates every 10 seconds
            </span>
            <Button
              variant="secondary"
              disabled={queue.isFetching}
              onClick={() => {
                void queue.refetch();
              }}
            >
              <Icon name="refresh" className={cn('size-4', queue.isFetching && 'motion-safe:animate-spin')} />
              Refresh
            </Button>
          </div>
        }
      />

      <p
        role="status"
        aria-live="polite"
        className={cn('text-sm text-success', notice ? 'animate-fade-up' : 'sr-only')}
      >
        {notice}
      </p>
      {problem !== null && (
        <div
          role="alert"
          className="flex animate-fade-up items-start gap-3 rounded-2xl border border-danger/30 bg-danger/8 p-4 text-sm"
        >
          <Icon name="alert" className="mt-0.5 size-5 shrink-0 text-danger" />
          <p className="flex-1">{problem}</p>
          <button
            type="button"
            className="rounded-lg px-2 text-ink-muted hover:text-ink focus-visible:outline-2"
            aria-label="Dismiss message"
            onClick={() => {
              setProblem(null);
            }}
          >
            <Icon name="close" className="size-4" />
          </button>
        </div>
      )}

      <h2 ref={listHeading} tabIndex={-1} className="sr-only">
        Waiting orders ({orders.length})
      </h2>

      {queue.isPending ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-busy="true">
          <span className="sr-only" role="status">
            Loading orders
          </span>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-64" />
          ))}
        </div>
      ) : queue.isError && queue.data === undefined ? (
        <ErrorState
          title="Orders could not be loaded"
          message={errorMessage(queue.error, 'Please try again.')}
          onRetry={() => {
            void queue.refetch();
          }}
        />
      ) : orders.length === 0 ? (
        <EmptyState
          icon="flame"
          title="No new orders"
          description="New orders from the tables appear here automatically."
        />
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {orders.map((order) => (
            <OrderCard key={order.id} order={order} now={now} busy={busyId === order.id} onAccept={onAccept} />
          ))}
        </ul>
      )}
      {queue.isError && queue.data !== undefined && (
        <p className="text-sm text-ink-muted" role="status">
          Could not refresh the list. Showing the last loaded orders.
        </p>
      )}
    </div>
  );
}
