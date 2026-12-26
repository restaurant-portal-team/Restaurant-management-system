import { useEffect, useRef, useState } from 'react';
import { Button } from '../components/ui/button';
import { type Column, DataTable } from '../components/ui/data-table';
import { Icon } from '../components/ui/icon';
import { LiveIndicator } from '../components/ui/live-indicator';
import { PageHeader } from '../components/ui/page-header';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/states';
import { BillDialog } from '../features/billing/bill-dialog';
import type { BillingOrder, PaymentState } from '../features/billing/billing-api';
import { dateTime } from '../features/billing/format';
import { useBillingOrders } from '../features/billing/use-billing';
import { orderErrorMessage } from '../features/kitchen/kitchen-shared';
import { formatPrice } from '../features/menu/money';
import { LoadMore } from '../features/orders/load-more';
import { tableName } from '../features/orders/order-api';
import { cn } from '../lib/cn';

const VIEWS: { value: PaymentState; label: string }[] = [
  { value: 'UNPAID', label: 'To pay' },
  { value: 'PAID', label: 'Paid' },
];

const time = (value: string | null) =>
  value === null ? '-' : <time dateTime={value}>{dateTime.format(new Date(value))}</time>;

/** F16 owner billing: served orders that still have to be paid, and paid ones with their receipt. */
export function BillingPage() {
  const [view, setView] = useState<PaymentState>('UNPAID');
  const [selected, setSelected] = useState<BillingOrder | null>(null);
  const query = useBillingOrders(view);
  const orders = query.data?.pages.flatMap((page) => page.orders);
  const live = (query.data?.pages.length ?? 0) <= 1;
  const paid = view === 'PAID';
  const heading = useRef<HTMLHeadingElement>(null);
  const dialogWasOpen = useRef(false);

  // After a payment the order's row is gone, so its button cannot take the focus back: use the list heading.
  useEffect(() => {
    if (selected !== null) dialogWasOpen.current = true;
    else if (dialogWasOpen.current) {
      dialogWasOpen.current = false;
      if (document.activeElement === null || document.activeElement === document.body) heading.current?.focus();
    }
  }, [selected]);

  const columns: Column<BillingOrder>[] = [
    { key: 'order', header: 'Order', cell: (o) => <span className="font-semibold">#{o.orderNumber}</span> },
    { key: 'table', header: 'Table', cell: (o) => tableName(o.table) },
    {
      key: 'time',
      header: paid ? 'Paid at' : 'Served at',
      cell: (o) => time(paid ? (o.payment?.paidAt ?? null) : o.servedAt),
    },
    { key: 'items', header: 'Items', align: 'right', cell: (o) => o.itemCount },
    {
      key: 'total',
      header: paid ? 'Paid' : 'To pay',
      align: 'right',
      cell: (o) => formatPrice(o.payment?.total ?? o.subtotal),
    },
    {
      key: 'bill',
      header: 'Bill',
      cell: (o) => (
        <Button
          variant="secondary"
          size="sm"
          aria-haspopup="dialog"
          aria-label={`Open bill for order #${String(o.orderNumber)}`}
          onClick={() => {
            setSelected(o);
          }}
        >
          <Icon name="receipt" className="size-4" />
          {paid ? 'Receipt' : 'Open bill'}
        </Button>
      ),
    },
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Billing"
        title="Billing"
        description="Take payment for served orders and print receipts. An order stays unpaid until you record its payment."
        actions={
          <div className="flex items-center gap-3">
            <LiveIndicator live={live}>{live ? 'Updates every 10 seconds' : 'Automatic updates paused'}</LiveIndicator>
            <Button variant="secondary" disabled={query.isFetching} onClick={() => void query.refetch()}>
              <Icon name="refresh" className={cn('size-4', query.isFetching && 'motion-safe:animate-spin')} />
              Refresh
            </Button>
          </div>
        }
      />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 ref={heading} tabIndex={-1} className="text-base font-semibold">
          {paid ? 'Paid orders' : 'Orders to pay'}
        </h2>
        <div role="group" aria-label="Payment status" className="inline-flex gap-1 rounded-lg border border-line bg-surface-sunken p-1">
          {VIEWS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={view === value}
              onClick={() => {
                setView(value);
              }}
              className={cn(
                'h-8 rounded-md px-3.5 text-[0.8125rem] font-semibold transition-[background-color,color,box-shadow] duration-150',
                view === value
                  ? 'bg-surface-raised text-ink shadow-(--shadow-card) ring-1 ring-line'
                  : 'text-ink-muted hover:text-ink',
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {query.isPending ? (
        <div className="space-y-3" aria-busy="true">
          <span className="sr-only" role="status">
            Loading orders
          </span>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-14" />
          ))}
        </div>
      ) : orders === undefined ? (
        <ErrorState
          title="Orders could not be loaded"
          message={orderErrorMessage(query.error, 'Please try again.', 'Your account can no longer use billing.')}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <>
          <DataTable
            stickyFirstColumn
            caption={paid ? 'Newest orders first' : 'Oldest orders first'}
            columns={columns}
            rows={orders}
            getRowKey={(o) => o.id}
            empty={
              <EmptyState
                icon="receipt"
                title={paid ? 'No paid orders yet' : 'Nothing to pay'}
                description={
                  paid
                    ? 'Orders appear here after you record their payment.'
                    : 'Orders appear here when they are served.'
                }
              />
            }
          />
          <LoadMore query={query} />
          {query.isError && !query.isFetchNextPageError ? (
            <p className="text-sm text-ink-muted" role="status">
              Could not refresh the list. Showing the last loaded orders.
            </p>
          ) : null}
        </>
      )}
      <BillDialog
        order={selected}
        onClose={() => {
          setSelected(null);
        }}
      />
    </div>
  );
}
