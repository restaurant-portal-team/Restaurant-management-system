import { Link } from 'react-router';
import { Button } from '../components/ui/button';
import { Icon, type IconName } from '../components/ui/icon';
import { PageHeader } from '../components/ui/page-header';
import { SectionCard } from '../components/ui/section-card';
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
  'flex min-w-0 animate-fade-up items-start gap-3.5 rounded-(--radius-card) border border-line bg-surface-raised p-4',
  'shadow-(--shadow-card) motion-reduce:animate-none',
);
const iconClass = 'grid size-10 shrink-0 place-items-center rounded-xl';

function CardBody({ label, value, icon, note, tone }: { label: string; value: number; icon: IconName; note: string; tone: string }) {
  return (
    <>
      <span className={cn(iconClass, tone)}>
        <Icon name={icon} className="size-5" />
      </span>
      <span className="min-w-0">
        <span className="block text-[0.8125rem] font-medium text-ink-muted">{label}</span>
        <span className="mt-0.5 block text-2xl leading-tight font-semibold tracking-[-0.02em] tabular-nums">{value}</span>
        <span className="mt-0.5 block text-xs text-ink-muted">{note}</span>
      </span>
    </>
  );
}

const BRAND = 'bg-brand-50 text-brand-700 dark:bg-brand-900/45 dark:text-brand-200';

function SummaryCards({ data }: { data: KitchenDashboard }) {
  const { counts } = data;
  const links: { label: string; value: number; icon: IconName; to: string; note: string; attention: boolean }[] = [
    { label: 'New orders', value: counts.pending, icon: 'flame', to: '/kitchen/new', note: 'Waiting to be accepted', attention: true },
    { label: 'Preparing', value: counts.preparing, icon: 'clock', to: '/kitchen/preparing', note: 'Being cooked now', attention: false },
    { label: 'Ready', value: counts.ready, icon: 'checkCircle', to: '/kitchen/ready', note: 'Waiting for a waiter', attention: false },
  ];
  return (
    <section aria-labelledby="kitchen-now-heading" className="space-y-3">
      <h2 id="kitchen-now-heading" className="text-base font-semibold">
        Right now
      </h2>
      <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 xl:grid-cols-4">
        {links.map((card) => (
          <Link
            key={card.to}
            to={card.to}
            aria-label={`${card.label}: ${String(card.value)}. Open the list`}
            className={cn(
              cardClass,
              'group transition-[border-color,box-shadow,transform] duration-200 hover:-translate-y-px hover:border-brand-300',
              'hover:shadow-(--shadow-pop) dark:hover:border-brand-700',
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
                'flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg px-2 py-2.5 transition-colors hover:bg-surface-sunken',
                'focus-visible:outline-2 focus-visible:outline-brand-500 motion-reduce:transition-none',
              )}
            >
              <span className="text-[0.9375rem] font-semibold tabular-nums">#{order.orderNumber}</span>
              <StatusBadge tone={STATUS_TONE[order.status]}>{STATUS_TEXT[order.status]}</StatusBadge>
              <span className="text-[0.8125rem]">{kitchenTableName(order.table)}</span>
              <span className="text-[0.8125rem] text-ink-muted">
                {order.itemCount} {order.itemCount === 1 ? 'item' : 'items'}
              </span>
              <span className="ml-auto text-[0.8125rem] text-ink-muted">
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
      <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 xl:grid-cols-4">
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
    <div className="space-y-6">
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
        <SectionCard
          title="Orders to work on"
          description="Oldest first · up to 8 new and preparing orders"
          bodyClassName="pt-1.5"
        >
          <RecentOrders orders={data.recent} now={now} />
        </SectionCard>
      ) : null}
    </div>
  );
}
