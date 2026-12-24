import { type ReactNode, type SubmitEvent, useState } from 'react';
import { Link } from 'react-router';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { DataTable } from '../components/ui/data-table';
import { FormField, Select, TextInput } from '../components/ui/form-field';
import { Icon, type IconName } from '../components/ui/icon';
import { PageHeader } from '../components/ui/page-header';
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
    <span className="inline-flex items-center gap-1 rounded-full bg-surface-sunken px-2 py-0.5 text-xs font-semibold text-ink">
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
    <Card className="flex animate-fade-up flex-col gap-2 p-5 motion-reduce:animate-none">
      <h3 className="text-sm font-medium text-ink-muted">{label}</h3>
      <p className="font-display text-2xl font-semibold tracking-tight tabular-nums">{format(metric.current)}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Change value={metric.changePercent} />
        <span className="text-xs text-ink-muted">previous: {format(metric.previous)}</span>
      </div>
      {hint ? <p className="text-xs text-pretty text-ink-muted">{hint}</p> : null}
    </Card>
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
        'group flex animate-fade-up items-start gap-4 rounded-(--radius-card) border border-line bg-surface-raised p-5',
        'shadow-(--shadow-card) transition-[border-color,transform] duration-200 hover:-translate-y-0.5',
        'hover:border-brand-400 motion-reduce:animate-none motion-reduce:transition-none motion-reduce:hover:translate-y-0',
      )}
    >
      <span
        className={cn(
          'grid size-11 shrink-0 place-items-center rounded-2xl',
          tone === 'attention' && value > 0
            ? 'bg-warning/12 text-warning'
            : 'bg-brand-50 text-brand-700 dark:bg-brand-900/40 dark:text-brand-200',
        )}
      >
        <Icon name={icon} className="size-5" />
      </span>
      <span className="min-w-0">
        <span className="block text-sm text-ink-muted">{label}</span>
        <span className="block font-display text-2xl font-semibold tabular-nums">{value}</span>
        {note ? <span className="block text-xs text-ink-muted">{note}</span> : null}
      </span>
    </Link>
  );
}

function Operational({ data }: { data: OwnerDashboard['operational'] }) {
  const stock = data.lowStockIngredients + data.outOfStockIngredients;
  return (
    <section aria-labelledby="live-heading" className="space-y-4">
      <div>
        <h2 id="live-heading" className="font-display text-xl font-semibold">
          Right now
        </h2>
        <p className="text-sm text-ink-muted">Current orders and stock. These do not change with the selected period.</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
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
    <form onSubmit={apply} className="flex flex-wrap items-end gap-3" aria-label="Reporting period">
      <FormField label="Period" className="w-48">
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
          <FormField label="From" className="w-44">
            <TextInput type="date" value={from} max={today} min="2020-01-01" onChange={(e) => {
                setFrom(e.target.value);
              }} />
          </FormField>
          <FormField label="To" className="w-44" error={error}>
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
    <div className="space-y-4">
      <p className="text-sm text-ink-muted">
        <span className="font-medium text-ink">{range(period.from, period.to)}</span>
        {period.complete ? '' : ' (so far)'} compared with {range(period.comparison.from, period.comparison.to)}, {basis}.
      </p>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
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
      caption="Top selling dishes"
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
        <li key={order.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
          <div className="min-w-0">
            <p className="font-semibold">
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
    <div className="space-y-6" aria-busy="true">
      <p className="sr-only" role="status">
        Loading dashboard…
      </p>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-32" />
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
    <div className="space-y-8">
      <PageHeader
        eyebrow="Owner workspace"
        title={firstName ? `Welcome, ${firstName}` : 'Welcome'}
        description="Live orders and stock, plus sales for the period you choose."
        actions={
          <Link to="/owner/orders" className={cn(linkClass, 'inline-flex items-center gap-2')}>
            <Icon name="orders" className="size-4" />
            View all orders
          </Link>
        }
      />

      <div className="flex flex-wrap items-center gap-3 text-xs text-ink-muted" aria-live="polite">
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

      <section aria-labelledby="sales-heading" className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h2 id="sales-heading" className="font-display text-xl font-semibold">
              Sales and orders
            </h2>
            <p className="text-sm text-ink-muted">Figures for the selected period, compared with the period before.</p>
          </div>
          <PeriodPicker query={query} timeZone={timeZone} onChange={setQuery} />
        </div>
        {data ? <Financial data={data} /> : null}
      </section>

      {data ? (
        <div className="grid gap-6 xl:grid-cols-2">
          <Card className="space-y-4">
            <div>
              <h2 className="font-display text-lg font-semibold">
                {data.salesChart.kind === 'SEVEN_DAY_TREND' ? 'Seven-day sales trend' : 'Daily paid sales'}
              </h2>
              <p className="text-sm text-ink-muted">
                {range(data.salesChart.from, data.salesChart.to)}
                {data.salesChart.kind === 'SEVEN_DAY_TREND'
                  ? ' · a separate trend, not today’s total'
                  : ' · the selected period'}
              </p>
            </div>
            <SalesChart
              days={data.salesChart.days}
              title={`Paid sales per day, ${range(data.salesChart.from, data.salesChart.to)}`}
            />
          </Card>
          <Card className="space-y-4">
            <div>
              <h2 className="font-display text-lg font-semibold">Top selling dishes</h2>
              <p className="text-sm text-ink-muted">
                By quantity in paid orders of the selected period. Gross sales use the prices at order time, before
                discounts, so they are not the same as paid sales.
              </p>
            </div>
            <TopDishes dishes={data.topDishes} />
          </Card>
        </div>
      ) : null}

      {data ? (
        <Card className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-lg font-semibold">Recent orders</h2>
            <Link to="/owner/orders" className={linkClass}>
              All orders
            </Link>
          </div>
          <RecentOrders orders={data.recentOrders} />
        </Card>
      ) : null}
    </div>
  );
}
