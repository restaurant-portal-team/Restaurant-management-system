import { type ReactNode, type SubmitEvent, useState } from 'react';
import { Link } from 'react-router';
import { Button } from '../components/ui/button';
import { DataTable } from '../components/ui/data-table';
import { FormField, Select, TextInput } from '../components/ui/form-field';
import { Icon, type IconName } from '../components/ui/icon';
import { PageHeader } from '../components/ui/page-header';
import { SectionCard } from '../components/ui/section-card';
import { StatCard } from '../components/ui/stat-card';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/states';
import { StatusBadge } from '../components/ui/status-badge';
import { useSession } from '../features/auth/use-auth';
import {
  customRangeError,
  type DashboardQuery,
  type Metric,
  type OwnerDashboard,
  PERIOD_OPTIONS,
  type PeriodKey,
} from '../features/dashboard/dashboard-api';
import { formatRange as range } from '../features/dashboard/format';
import { SalesChart } from '../features/dashboard/sales-chart';
import { useOwnerDashboard } from '../features/dashboard/use-owner-dashboard';
import { orderErrorMessage } from '../features/kitchen/kitchen-shared';
import { formatPrice } from '../features/menu/money';
import { tableName } from '../features/orders/order-api';
import { STATUS_TEXT, STATUS_TONE } from '../features/orders/order-status';
import { cn } from '../lib/cn';

const DEFAULT_ZONE = 'Asia/Karachi';
const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const linkClass = 'font-medium text-brand-700 underline-offset-4 hover:underline dark:text-brand-300';

/** Today's date in the business zone (YYYY-MM-DD), only for the date pickers; the server decides what is valid. */
function businessToday(timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    new Date(),
  );
}

/** Direction and size only: an increase is not automatically good (more cancellations or discounts are not). */
function Change({ value }: { value: string | null }) {
  if (value === null) {
    return <span className="text-xs text-ink-muted">No comparison available</span>;
  }
  const down = value.startsWith('-');
  const flat = /^-?0\.0$/.test(value);
  const label = flat ? 'No change' : `${down ? 'Down' : 'Up'} ${value.replace('-', '')}%`;
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-surface-sunken px-1.5 py-px text-[0.6875rem] font-semibold text-ink">
      <span aria-hidden="true">{flat ? '→' : down ? '↓' : '↑'}</span>
      {label}
    </span>
  );
}

function Kpi<T>({
  label,
  metric,
  format,
  hint,
}: {
  label: string;
  metric: Metric<T>;
  format: (value: T) => string;
  hint?: string;
}) {
  return (
    <StatCard
      labelAs="h3"
      label={label}
      value={format(metric.current)}
      hint={hint}
      footer={
        <>
          <Change value={metric.changePercent} />
          <span className="text-ink-muted">previous: {format(metric.previous)}</span>
        </>
      }
    />
  );
}

function LiveCard({
  label,
  value,
  icon,
  to,
  note,
  tone = 'default',
}: {
  label: string;
  value: number;
  icon: IconName;
  to: string;
  note?: ReactNode;
  tone?: 'default' | 'attention';
}) {
  return (
    <Link
      to={to}
      className={cn(
        'group flex min-w-0 animate-fade-up items-start justify-between gap-3 rounded-(--radius-card) border border-line',
        'bg-surface-raised p-4 shadow-(--shadow-card) transition-[border-color,box-shadow,transform] duration-200',
        'hover:-translate-y-px hover:border-brand-300 hover:shadow-(--shadow-pop) dark:hover:border-brand-700',
        'motion-reduce:animate-none motion-reduce:transition-none motion-reduce:hover:translate-y-0',
      )}
    >
      <span className="min-w-0">
        <span className="block text-[0.8125rem] font-medium text-ink-muted">{label}</span>
        <span className="mt-1 block text-2xl leading-tight font-semibold tracking-[-0.02em] tabular-nums">{value}</span>
        {note ? <span className="mt-1 block text-xs text-ink-muted">{note}</span> : null}
      </span>
      <span
        className={cn(
          'grid size-8 shrink-0 place-items-center rounded-lg transition-colors',
          tone === 'attention' && value > 0
            ? 'bg-warning/12 text-warning'
            : 'bg-brand-50 text-brand-700 dark:bg-brand-900/45 dark:text-brand-200',
        )}
      >
        <Icon name={icon} className="size-4" />
      </span>
    </Link>
  );
}

function Operational({ data }: { data: OwnerDashboard['operational'] }) {
  const stock = data.lowStockIngredients + data.outOfStockIngredients;
  return (
    <section aria-labelledby="live-heading" className="space-y-3">
      <div>
        <h2 id="live-heading" className="text-base font-semibold">
          Live Restaurant Overview
        </h2>
        <p className="text-xs text-ink-muted">Live orders and stock, independent of the selected period.</p>
      </div>
      <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        <LiveCard label="Waiting for kitchen" value={data.pendingOrders} icon="flame" to="/owner/orders" />
        <LiveCard label="Preparing" value={data.preparingOrders} icon="clock" to="/owner/orders" />
        <LiveCard label="Ready to serve" value={data.readyOrders} icon="checkCircle" to="/owner/orders" />
        <LiveCard
          label="Served, not paid"
          value={data.servedUnpaidOrders}
          icon="receipt"
          to="/owner/billing"
          tone="attention"
        />
        <LiveCard
          label="Ingredients low or out"
          value={stock}
          icon="alert"
          to="/owner/inventory/alerts"
          tone="attention"
          note={`${String(data.outOfStockIngredients)} out of stock · ${String(data.unreadStockAlerts)} unread alerts`}
        />
      </div>
    </section>
  );
}

function PeriodPicker({
  query,
  timeZone,
  onChange,
}: {
  query: DashboardQuery;
  timeZone: string;
  onChange: (query: DashboardQuery) => void;
}) {
  const today = businessToday(timeZone);
  const [period, setPeriod] = useState<PeriodKey>(query.period);
  const [from, setFrom] = useState(query.period === 'custom' ? query.from : today);
  const [to, setTo] = useState(query.period === 'custom' ? query.to : today);
  const [error, setError] = useState<string | null>(null);

  function select(next: PeriodKey) {
    setPeriod(next);
    setError(null);
    if (next !== 'custom') onChange({ period: next });
  }

  function apply(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const problem = customRangeError(from, to, today);
    setError(problem);
    if (problem === null) onChange({ period: 'custom', from, to });
  }

  return (
    <form onSubmit={apply} className="flex flex-wrap items-end gap-2" aria-label="Reporting period">
      <FormField label="Period" className="w-44">
        <Select value={period} onChange={(e) => {
            select(e.target.value as PeriodKey);
          }}>
          {PERIOD_OPTIONS.map((option) => (
            <option key={option.key} value={option.key}>
              {option.label}
            </option>
          ))}
        </Select>
      </FormField>
      {period === 'custom' ? (
        <>
          <FormField label="From" className="w-40">
            <TextInput type="date" value={from} max={today} min="2020-01-01" onChange={(e) => {
                setFrom(e.target.value);
              }} />
          </FormField>
          <FormField label="To" className="w-40" error={error}>
            <TextInput type="date" value={to} max={today} min="2020-01-01" onChange={(e) => {
                setTo(e.target.value);
              }} />
          </FormField>
          <Button type="submit" variant="secondary">
            Apply
          </Button>
        </>
      ) : null}
    </form>
  );
}

function Financial({ data }: { data: OwnerDashboard }) {
  const { financial, period } = data;
  const count = (value: number) => value.toLocaleString();
  const amount = (value: string | null) => (value === null ? 'Not available' : formatPrice(value));
  const basis =
    period.comparison.basis === 'SAME_ELAPSED_TIME'
      ? 'up to the same point in time, because the selected period is still running'
      : 'the whole previous period';
  return (
    <div className="space-y-3">
      <p className="text-xs text-ink-muted">
        <span className="font-medium text-ink">{range(period.from, period.to)}</span>
        {period.complete ? '' : ' (so far)'} compared with {range(period.comparison.from, period.comparison.to)}, {basis}.
      </p>
      <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 xl:grid-cols-3">
        <Kpi
          label="Paid sales"
          metric={financial.paidSales}
          format={amount}
          hint="Net amounts received, after discounts, by payment time."
        />
        <Kpi label="Paid orders" metric={financial.paidOrders} format={count} />
        <Kpi
          label="Average paid order"
          metric={financial.averagePaidOrderValue}
          format={amount}
          hint="Paid sales divided by paid orders."
        />
        <Kpi label="Discounts given" metric={financial.discounts} format={amount} hint="On orders paid in the period." />
        <Kpi
          label="Total orders"
          metric={financial.totalOrders}
          format={count}
          hint="Orders placed in the period that are not cancelled, paid or not."
        />
        <Kpi
          label="Cancelled orders"
          metric={financial.cancelledOrders}
          format={count}
          hint="By cancellation time."
        />
      </div>
    </div>
  );
}

function TopDishes({ dishes }: { dishes: OwnerDashboard['topDishes'] }) {
  return (
    <DataTable
      className="rounded-none border-x-0 border-b-0 shadow-none"
      caption="Top selling dishes"
      captionHidden
      columns={[
        { key: 'rank', header: '#', cell: (d) => d.rank },
        { key: 'name', header: 'Dish', cell: (d) => <span className="font-medium">{d.name}</span> },
        { key: 'qty', header: 'Quantity sold', align: 'right', cell: (d) => d.quantity.toLocaleString() },
        {
          key: 'gross',
          header: 'Gross Sales (Before Discounts)',
          align: 'right',
          cell: (d) => formatPrice(d.grossSales),
        },
      ]}
      rows={dishes}
      getRowKey={(d) => String(d.rank)}
      empty={<EmptyState icon="menuBook" title="No dishes sold" description="No paid orders in the selected period." />}
    />
  );
}

function RecentOrders({ orders }: { orders: OwnerDashboard['recentOrders'] }) {
  if (orders.length === 0) return <EmptyState icon="orders" title="No orders yet" />;
  return (
    <ul className="divide-y divide-line">
      {orders.map((order) => (
        <li key={order.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 py-2.5">
          <div className="min-w-0">
            <p className="text-[0.8125rem] font-semibold">
              #{order.orderNumber} <span className="font-normal text-ink-muted">· {tableName(order.table)}</span>
            </p>
            <p className="text-xs text-ink-muted">
              <time dateTime={order.createdAt}>{dateTime.format(new Date(order.createdAt))}</time> · {order.itemCount}{' '}
              {order.itemCount === 1 ? 'item' : 'items'} · {formatPrice(order.subtotal)}
            </p>
          </div>
          <div className="flex gap-2">
            <StatusBadge tone={STATUS_TONE[order.status]}>{STATUS_TEXT[order.status]}</StatusBadge>
            <StatusBadge tone={order.paymentStatus === 'PAID' ? 'success' : 'warning'}>
              {order.paymentStatus === 'PAID' ? 'Paid' : 'Unpaid'}
            </StatusBadge>
          </div>
        </li>
      ))}
    </ul>
  );
}

function LoadingDashboard() {
  return (
    <div className="space-y-5" aria-busy="true">
      <p className="sr-only" role="status">
        Loading dashboard…
      </p>
      <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-[5.5rem]" />
        ))}
      </div>
      <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-28" />
        ))}
      </div>
      <Skeleton className="h-64" />
    </div>
  );
}

/** F18 Owner dashboard: real figures from GET /dashboard/owner only (decision U2: never sample data). */
export function OwnerDashboardPage() {
  const session = useSession();
  const firstName = session.data?.fullName.split(' ')[0] ?? '';
  const [query, setQuery] = useState<DashboardQuery>({ period: 'today' });
  const dashboard = useOwnerDashboard(query);
  const data = dashboard.data;
  const timeZone = data?.timezone ?? DEFAULT_ZONE;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Owner workspace"
        title={firstName ? `Welcome, ${firstName}` : 'Welcome'}
        actions={
          <Link
            to="/owner/orders"
            className="inline-flex h-9 items-center gap-2 rounded-lg border border-line bg-surface-raised px-3.5 text-sm font-medium shadow-xs transition-colors hover:border-line-strong hover:bg-surface-sunken"
          >
            <Icon name="orders" className="size-4 text-ink-muted" />
            View all orders
          </Link>
        }
      />

      <div className="-mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted" aria-live="polite">
        {dashboard.dataUpdatedAt > 0 ? (
          <span>
            Last updated <time dateTime={new Date(dashboard.dataUpdatedAt).toISOString()}>
              {time.format(dashboard.dataUpdatedAt)}
            </time>
            {dashboard.isFetching ? ' · refreshing…' : ' · refreshes every 30 seconds'}
          </span>
        ) : null}
        {data !== undefined && dashboard.isError ? (
          <span role="status" className="font-medium text-warning">
            Could not refresh: showing the last figures received.
          </span>
        ) : null}
        {data ? <span>Business days in {data.timezone}</span> : null}
      </div>

      {data === undefined && dashboard.isPending ? <LoadingDashboard /> : null}
      {data === undefined && dashboard.isError ? (
        <ErrorState
          title="Could not load the dashboard"
          message={orderErrorMessage(
            dashboard.error,
            'Please try again in a moment.',
            'Only the owner can see the dashboard.',
          )}
          onRetry={() => void dashboard.refetch()}
        />
      ) : null}

      {data ? <Operational data={data.operational} /> : null}

      <section aria-labelledby="sales-heading" className="space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 id="sales-heading" className="text-base font-semibold">
              Sales and orders
            </h2>
            <p className="text-xs text-ink-muted">The selected period, compared with the one before.</p>
          </div>
          <PeriodPicker query={query} timeZone={timeZone} onChange={setQuery} />
        </div>
        {data ? <Financial data={data} /> : null}
      </section>

      {data ? (
        // grid-cols-1 = minmax(0, 1fr): a wide table in one card can no longer stretch the shared column (MP4 fix).
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <SectionCard
            title={data.salesChart.kind === 'SEVEN_DAY_TREND' ? 'Seven-day sales trend' : 'Daily paid sales'}
            description={
              <>
                {range(data.salesChart.from, data.salesChart.to)}
                {data.salesChart.kind === 'SEVEN_DAY_TREND'
                  ? ' · a separate trend, not today’s total'
                  : ' · the selected period'}
              </>
            }
          >
            <SalesChart
              days={data.salesChart.days}
              title={`Paid sales per day, ${range(data.salesChart.from, data.salesChart.to)}`}
            />
          </SectionCard>
          <SectionCard
            flush
            title="Top selling dishes"
            description="By quantity in paid orders. Gross sales use order-time prices before discounts, so they differ from paid sales."
          >
            <TopDishes dishes={data.topDishes} />
          </SectionCard>
        </div>
      ) : null}

      {data ? (
        <SectionCard
          title="Recent orders"
          bodyClassName="pt-1"
          actions={
            <Link to="/owner/orders" className={cn(linkClass, 'text-[0.8125rem]')}>
              All orders
            </Link>
          }
        >
          <RecentOrders orders={data.recentOrders} />
        </SectionCard>
      ) : null}
    </div>
  );
}
