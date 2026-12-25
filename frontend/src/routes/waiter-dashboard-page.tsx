import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Button } from '../components/ui/button';
import { Icon, type IconName } from '../components/ui/icon';
import { IconButton } from '../components/ui/icon-button';
import { PageHeader } from '../components/ui/page-header';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/states';
import { useSession } from '../features/auth/use-auth';
import { formatDay, fullDay } from '../features/dashboard/format';
import { isAuthorizationLoss } from '../features/dashboard/use-kitchen-dashboard';
import {
  useWaiterDashboard,
  WAITER_STALE_MS,
  waiterDashboardQueryKey,
  waiterSnapshotAgeMs,
} from '../features/dashboard/use-waiter-dashboard';
import type { WaiterDashboard, WaiterReadyOrder } from '../features/dashboard/waiter-dashboard-api';
import { kitchenTableName, waitingText } from '../features/kitchen/kitchen-api';
import { orderErrorMessage, useNow } from '../features/kitchen/kitchen-shared';
import { ConfirmServedDialog, type ServeProblem } from '../features/waiter/confirm-served-dialog';
import { useMarkServed } from '../features/waiter/use-waiter';
import { isUnknownOutcome, type WaiterOrder } from '../features/waiter/waiter-api';
import { ApiError } from '../lib/api-client';
import { cn } from '../lib/cn';

const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });
const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const cardClass = cn(
  'flex min-w-0 animate-fade-up items-start gap-3.5 rounded-(--radius-card) border border-line bg-surface-raised p-4',
  'shadow-(--shadow-card) motion-reduce:animate-none',
);
const linkClass = cn(
  'group transition-[border-color,box-shadow,transform] duration-200 hover:-translate-y-px hover:border-brand-300',
  'hover:shadow-(--shadow-pop) dark:hover:border-brand-700',
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500',
  'motion-reduce:transition-none motion-reduce:hover:translate-y-0',
);
const BRAND = 'bg-brand-50 text-brand-700 dark:bg-brand-900/40 dark:text-brand-200';
const ATTENTION = 'bg-warning/12 text-warning';

const waiterErrorMessage = (error: unknown, fallback: string) =>
  orderErrorMessage(error, fallback, 'Your account can no longer serve orders.');
/** The server did not apply the request and the same request may work in a moment (same rule as F14). */
const canRetry = (error: unknown) => error instanceof ApiError && (error.status === 503 || error.status === 429);

interface Metric {
  label: string;
  value: number;
  icon: IconName;
  note: string;
  tone: string;
  /** Existing list this figure opens; informational figures have none and are not clickable. */
  to?: string;
  destination?: string;
}

function CardBody({ metric }: { metric: Metric }) {
  return (
    <>
      <span className={cn('grid size-10 shrink-0 place-items-center rounded-xl', metric.tone)}>
        <Icon name={metric.icon} className="size-5" />
      </span>
      <span className="min-w-0">
        <span className="block text-[0.8125rem] font-medium text-ink-muted">{metric.label}</span>
        <span className="mt-0.5 block text-2xl leading-tight font-semibold tracking-[-0.02em] tabular-nums">
          {metric.value}
        </span>
        <span className="mt-0.5 block text-xs text-ink-muted">{metric.note}</span>
      </span>
    </>
  );
}

function SummaryCards({ data }: { data: WaiterDashboard }) {
  const { counts } = data;
  const metrics: Metric[] = [
    { label: 'Ready to serve', value: counts.ready, icon: 'bell', note: 'Waiting for a waiter', to: '/waiter/ready',
      destination: 'Open Ready to Serve', tone: counts.ready > 0 ? ATTENTION : BRAND },
    { label: 'Active orders', value: counts.activeOrders, icon: 'orders', note: 'Pending, preparing and ready',
      to: '/waiter/orders', destination: 'Open Active Orders', tone: BRAND },
    { label: 'Pending', value: counts.pending, icon: 'clock', note: 'Waiting for the kitchen', to: '/waiter/orders',
      destination: 'Open Active Orders', tone: BRAND },
    { label: 'Preparing', value: counts.preparing, icon: 'flame', note: 'Being cooked now', to: '/waiter/orders',
      destination: 'Open Active Orders', tone: BRAND },
    { label: 'Active tables', value: counts.activeTables, icon: 'table', note: 'Tables with an unserved order',
      tone: BRAND },
    { label: 'Served by you today', value: counts.servedByYouToday, icon: 'checkCircle',
      note: `Business day ${formatDay(data.businessDate, fullDay)}`, tone: BRAND },
  ];
  return (
    <section aria-labelledby="waiter-now-heading" className="space-y-3">
      <h2 id="waiter-now-heading" className="text-base font-semibold">
        Right now
      </h2>
      <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 xl:grid-cols-3">
        {metrics.map((metric) =>
          metric.to === undefined ? (
            <div key={metric.label} role="group" aria-label={`${metric.label}: ${String(metric.value)}`} className={cardClass}>
              <CardBody metric={metric} />
            </div>
          ) : (
            <Link
              key={metric.label}
              to={metric.to}
              aria-label={`${metric.label}: ${String(metric.value)}. ${metric.destination ?? ''}`}
              className={cn(cardClass, linkClass)}
            >
              <CardBody metric={metric} />
            </Link>
          ),
        )}
      </div>
    </section>
  );
}

function ReadyOrders({
  orders,
  now,
  onServe,
}: {
  orders: WaiterReadyOrder[];
  now: number;
  onServe: (order: WaiterReadyOrder) => void;
}) {
  if (orders.length === 0) {
    return <EmptyState icon="checkCircle" title="Nothing to serve" description="Orders appear here when the kitchen marks them ready." />;
  }
  return (
    <ul className="divide-y divide-line">
      {orders.map((order) => (
        <li key={order.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-1 py-2.5">
          <span className="text-[0.9375rem] font-semibold tabular-nums">#{order.orderNumber}</span>
          <span className="text-[0.8125rem]">{kitchenTableName(order.table)}</span>
          <span className="text-[0.8125rem] text-ink-muted">
            {order.itemCount} {order.itemCount === 1 ? 'item' : 'items'}
          </span>
          <span className="text-[0.8125rem] text-ink-muted sm:ml-auto">
            Ready since <time dateTime={order.readyAt}>{clock.format(Date.parse(order.readyAt))}</time>
            {' · '}
            <span className="font-semibold text-ink">{waitingText(order.readyAt, now)}</span>
          </span>
          <Button
            className="min-h-11 w-full sm:w-auto"
            aria-label={`Serve order #${String(order.orderNumber)}`}
            onClick={() => {
              onServe(order);
            }}
          >
            <Icon name="checkCircle" className="size-4" />
            Serve
          </Button>
        </li>
      ))}
    </ul>
  );
}

function Loading() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading the waiter dashboard">
      <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 xl:grid-cols-3">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
      <Skeleton className="h-64" />
    </div>
  );
}

/** The F14 dialog takes a WaiterOrder; it only shows the order number and table. */
const toWaiterOrder = (order: WaiterReadyOrder): WaiterOrder => ({
  id: order.id,
  orderNumber: order.orderNumber,
  status: 'READY',
  table: order.table,
  items: [],
  readyAt: order.readyAt,
});

/**
 * F20 Waiter dashboard: live counts and the oldest READY orders from GET /dashboard/waiter. Serving reuses the F14
 * dialog, mutation and POST /orders/:id/mark-served (server: WAITER only, row lock, one transition); afterwards the
 * dashboard is re-read from the server (no optimistic counters).
 */
export function WaiterDashboardPage() {
  const session = useSession();
  const firstName = session.data?.fullName.split(' ')[0] ?? '';
  const dashboard = useWaiterDashboard(session.data?.id);
  const queryClient = useQueryClient();
  const serve = useMarkServed();
  const now = useNow(15_000);
  const [target, setTarget] = useState<WaiterOrder | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogProblem, setDialogProblem] = useState<ServeProblem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const sending = useRef(false);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const dialogWasOpen = useRef(false);
  // After a 401/403 the last figures are hidden at once, even though the query still holds them until unmount.
  const data = isAuthorizationLoss(dashboard.error) ? undefined : dashboard.data;
  const stale = data !== undefined && waiterSnapshotAgeMs(data, now) > WAITER_STALE_MS;

  // If the served order's button is gone after the dialog closes, keep keyboard focus on the list.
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
          setDialogProblem({ kind: 'failed', text: waiterErrorMessage(error, `Order #${number} was not served. Please try again.`) });
        } else {
          // Definite refusal (e.g. another waiter served it): the refreshed dashboard is the truth.
          close();
          setProblem(waiterErrorMessage(error, `Order #${number} was not served.`));
        }
      },
      onSettled: () => {
        sending.current = false;
        setBusy(false);
        // Re-read the figures from the server; any poll already running is cancelled so it cannot show older counts.
        void queryClient.invalidateQueries({ queryKey: waiterDashboardQueryKey });
      },
    });
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Waiter workspace"
        title={firstName ? `Welcome, ${firstName}` : 'Welcome'}
        description="Orders to serve and your tables at a glance."
        actions={
          <Button
            variant="secondary"
            onClick={() => void dashboard.refetch({ cancelRefetch: false })}
            disabled={dashboard.isFetching}
            aria-label="Refresh the waiter dashboard"
          >
            <Icon name="refresh" className={cn('size-4', dashboard.isFetching && 'animate-spin motion-reduce:animate-none')} />
            {dashboard.isFetching ? 'Refreshing…' : 'Refresh'}
          </Button>
        }
      />

      <div className="-mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted" aria-live="polite">
        {data ? (
          <span>
            Figures as of <time dateTime={data.generatedAt}>{time.format(Date.parse(data.generatedAt))}</time>
            {' · refreshes every 30 seconds'}
          </span>
        ) : null}
        {data !== undefined && dashboard.isError ? (
          <span role="status" className="font-medium text-warning">
            Could not refresh: showing the last figures received.
          </span>
        ) : null}
        {stale && !dashboard.isError ? (
          <span role="status" className="font-medium text-warning">
            These figures may be out of date.
          </span>
        ) : null}
      </div>

      {notice !== null ? (
        <p role="status" className="flex items-center justify-between gap-3 rounded-lg border border-success/30 bg-success/8 py-1.5 pr-1.5 pl-3 text-[0.8125rem]">
          {notice}
          <IconButton
            icon="close"
            size="sm"
            label="Dismiss"
            onClick={() => {
              setNotice(null);
            }}
          />
        </p>
      ) : null}
      {problem !== null ? (
        <p role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-danger/30 bg-danger/8 py-1.5 pr-1.5 pl-3 text-[0.8125rem]">
          {problem}
          <IconButton
            icon="close"
            size="sm"
            label="Dismiss"
            onClick={() => {
              setProblem(null);
            }}
          />
        </p>
      ) : null}

      {data === undefined && dashboard.isPending ? <Loading /> : null}
      {data === undefined && dashboard.isError ? (
        <ErrorState
          title="Could not load the waiter dashboard"
          message={orderErrorMessage(dashboard.error, 'Please try again in a moment.', 'Only waiters can see this dashboard.')}
          onRetry={() => void dashboard.refetch()}
        />
      ) : null}

      {data ? <SummaryCards data={data} /> : null}
      {data ? (
        <section className="min-w-0 space-y-2 rounded-(--radius-card) border border-line bg-surface-raised px-4 pt-3.5 pb-3 shadow-(--shadow-card) sm:px-5">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <h2 ref={listHeading} tabIndex={-1} className="text-[0.9375rem] font-semibold focus:outline-none">
                Ready to serve
              </h2>
              <p className="mt-0.5 text-xs text-ink-muted">Longest waiting first · up to 8 orders</p>
            </div>
            {data.counts.ready > data.ready.length ? (
              <Link to="/waiter/ready" className="text-[0.8125rem] font-medium text-brand-700 underline-offset-4 hover:underline dark:text-brand-300">
                See all {data.counts.ready} ready orders
              </Link>
            ) : null}
          </div>
          <ReadyOrders
            orders={data.ready}
            now={now}
            onServe={(order) => {
              setProblem(null);
              setNotice(null);
              setTarget(toWaiterOrder(order));
            }}
          />
        </section>
      ) : null}

      <ConfirmServedDialog
        order={target}
        busy={busy}
        problem={dialogProblem}
        onCancel={close}
        onConfirm={() => {
          if (target !== null) confirm(target);
        }}
      />
    </div>
  );
}
