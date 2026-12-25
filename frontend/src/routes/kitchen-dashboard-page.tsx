import { Link } from 'react-router';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { Icon, type IconName } from '../components/ui/icon';
import { PageHeader } from '../components/ui/page-header';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/states';
import { StatusBadge } from '../components/ui/status-badge';
import { useSession } from '../features/auth/use-auth';
import { formatDay, fullDay } from '../features/dashboard/format';
import type { KitchenDashboard, KitchenRecentOrder } from '../features/dashboard/kitchen-dashboard-api';
import {
  isAuthorizationLoss,
  KITCHEN_STALE_MS,
  snapshotAgeMs,
  useKitchenDashboard,
} from '../features/dashboard/use-kitchen-dashboard';
import { kitchenTableName, waitingText } from '../features/kitchen/kitchen-api';
import { orderErrorMessage, useNow } from '../features/kitchen/kitchen-shared';
import { STATUS_TEXT, STATUS_TONE } from '../features/orders/order-status';
import { cn } from '../lib/cn';

const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });
const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const LIST_OF: Record<KitchenRecentOrder['status'], string> = { PENDING: '/kitchen/new', PREPARING: '/kitchen/preparing' };
const cardClass = cn(
  'flex animate-fade-up items-start gap-4 rounded-(--radius-card) border border-line bg-surface-raised p-5',
  'shadow-(--shadow-card) motion-reduce:animate-none',
);
const iconClass = 'grid size-11 shrink-0 place-items-center rounded-2xl';

function CardBody({ label, value, icon, note, tone }: { label: string; value: number; icon: IconName; note: string; tone: string }) {
  return (
    <>
      <span className={cn(iconClass, tone)}>
        <Icon name={icon} className="size-5" />
      </span>
      <span className="min-w-0">
        <span className="block text-sm text-ink-muted">{label}</span>
        <span className="block font-display text-2xl font-semibold tabular-nums">{value}</span>
        <span className="block text-xs text-ink-muted">{note}</span>
      </span>
    </>
  );
}

const BRAND = 'bg-brand-50 text-brand-700 dark:bg-brand-900/40 dark:text-brand-200';

function SummaryCards({ data }: { data: KitchenDashboard }) {
  const { counts } = data;
  const links: { label: string; value: number; icon: IconName; to: string; note: string; attention: boolean }[] = [
    { label: 'New orders', value: counts.pending, icon: 'flame', to: '/kitchen/new', note: 'Waiting to be accepted', attention: true },
    { label: 'Preparing', value: counts.preparing, icon: 'clock', to: '/kitchen/preparing', note: 'Being cooked now', attention: false },
    { label: 'Ready', value: counts.ready, icon: 'checkCircle', to: '/kitchen/ready', note: 'Waiting for a waiter', attention: false },
  ];
  return (
    <section aria-labelledby="kitchen-now-heading" className="space-y-4">
      <h2 id="kitchen-now-heading" className="font-display text-xl font-semibold">
        Right now
      </h2>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {links.map((card) => (
          <Link
            key={card.to}
            to={card.to}
            aria-label={`${card.label}: ${String(card.value)}. Open the list`}
            className={cn(
              cardClass,
              'group transition-[border-color,transform] duration-200 hover:-translate-y-0.5 hover:border-brand-400',
              'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500',
              'motion-reduce:transition-none motion-reduce:hover:translate-y-0',
            )}
          >
            <CardBody
              label={card.label}
              value={card.value}
              icon={card.icon}
              note={card.note}
              tone={card.attention && card.value > 0 ? 'bg-warning/12 text-warning' : BRAND}
            />
          </Link>
        ))}
        <div role="group" aria-label={`Made ready today: ${String(counts.readyToday)}`} className={cardClass}>
          <CardBody
            label="Made ready today"
            value={counts.readyToday}
            icon="sparkle"
            note={`Business day ${formatDay(data.businessDate, fullDay)}, served ones included`}
            tone={BRAND}
          />
        </div>
      </div>
    </section>
  );
}

function RecentOrders({ orders, now }: { orders: KitchenRecentOrder[]; now: number }) {
  if (orders.length === 0) {
    return <EmptyState icon="checkCircle" title="No orders waiting" description="New and preparing orders appear here." />;
  }
  return (
    <ul className="divide-y divide-line">
      {orders.map((order) => {
        const label = order.status === 'PENDING' ? 'Waiting since' : 'Preparing since';
        return (
          <li key={order.id}>
            <Link
              to={LIST_OF[order.status]}
              className={cn(
                'flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl px-2 py-3 transition-colors hover:bg-surface-sunken',
                'focus-visible:outline-2 focus-visible:outline-brand-500 motion-reduce:transition-none',
              )}
            >
              <span className="font-display text-lg font-semibold tabular-nums">#{order.orderNumber}</span>
              <StatusBadge tone={STATUS_TONE[order.status]}>{STATUS_TEXT[order.status]}</StatusBadge>
              <span className="text-sm">{kitchenTableName(order.table)}</span>
              <span className="text-sm text-ink-muted">
                {order.itemCount} {order.itemCount === 1 ? 'item' : 'items'}
              </span>
              <span className="ml-auto text-sm text-ink-muted">
                {label} <time dateTime={order.since}>{clock.format(Date.parse(order.since))}</time>
                {' · '}
                <span className="font-semibold text-ink">{waitingText(order.since, now)}</span>
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function Loading() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading the kitchen dashboard">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
      <Skeleton className="h-64" />
    </div>
  );
}

/** F19 Kitchen dashboard: live counts and actionable orders from GET /dashboard/kitchen only. Read-only. */
export function KitchenDashboardPage() {
  const session = useSession();
  const firstName = session.data?.fullName.split(' ')[0] ?? '';
  const dashboard = useKitchenDashboard(session.data?.id);
  const now = useNow(15_000);
  // After a 401/403 the last figures are hidden at once, even though the query still holds them until unmount.
  const data = isAuthorizationLoss(dashboard.error) ? undefined : dashboard.data;
  const stale = data !== undefined && snapshotAgeMs(data, now) > KITCHEN_STALE_MS;

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Kitchen staff workspace"
        title={firstName ? `Welcome, ${firstName}` : 'Welcome'}
        description="New, preparing and ready orders at a glance."
        actions={
          <Button
            variant="secondary"
            onClick={() => void dashboard.refetch({ cancelRefetch: false })}
            disabled={dashboard.isFetching}
            aria-label="Refresh the kitchen dashboard"
          >
            <Icon name="refresh" className={cn('size-4', dashboard.isFetching && 'animate-spin motion-reduce:animate-none')} />
            {dashboard.isFetching ? 'Refreshing…' : 'Refresh'}
          </Button>
        }
      />

      <div className="flex flex-wrap items-center gap-3 text-xs text-ink-muted" aria-live="polite">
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

      {data === undefined && dashboard.isPending ? <Loading /> : null}
      {data === undefined && dashboard.isError ? (
        <ErrorState
          title="Could not load the kitchen dashboard"
          message={orderErrorMessage(dashboard.error, 'Please try again in a moment.', 'Only kitchen staff can see this dashboard.')}
          onRetry={() => void dashboard.refetch()}
        />
      ) : null}

      {data ? <SummaryCards data={data} /> : null}
      {data ? (
        <Card className="space-y-3">
          <div>
            <h2 className="font-display text-lg font-semibold">Orders to work on</h2>
            <p className="text-sm text-ink-muted">Oldest first · up to 8 new and preparing orders</p>
          </div>
          <RecentOrders orders={data.recent} now={now} />
        </Card>
      ) : null}
    </div>
  );
}
