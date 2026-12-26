import { type SubmitEvent, useState } from 'react';
import { Button } from '../components/ui/button';
import { type Column, DataTable } from '../components/ui/data-table';
import { FormField, Select, TextInput } from '../components/ui/form-field';
import { Icon } from '../components/ui/icon';
import { LiveIndicator } from '../components/ui/live-indicator';
import { PageHeader } from '../components/ui/page-header';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/states';
import { StatusBadge } from '../components/ui/status-badge';
import { orderErrorMessage } from '../features/kitchen/kitchen-shared';
import { formatPrice } from '../features/menu/money';
import { LoadMore } from '../features/orders/load-more';
import { tableName } from '../features/orders/order-api';
import { OrderDetailDialog } from '../features/orders/order-detail-dialog';
import {
  isOrderStatus,
  ORDER_STATUSES,
  type OrderStatus,
  STATUS_TEXT,
  STATUS_TONE,
} from '../features/orders/order-status';
import type { OwnerOrder } from '../features/orders/order-views-api';
import { useOwnerOrders } from '../features/orders/use-order-views';
import { cn } from '../lib/cn';

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const ORDER_NUMBER = /^[1-9]\d{0,8}$/;

/** F15 owner view of every order, newest first. Read only: status changes belong to the kitchen and waiters. */
export function OwnerOrdersPage() {
  const [status, setStatus] = useState<OrderStatus | ''>('');
  const [search, setSearch] = useState('');
  const [orderNumber, setOrderNumber] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [selected, setSelected] = useState<OwnerOrder | null>(null);
  const query = useOwnerOrders({
    ...(status === '' ? {} : { status }),
    ...(orderNumber === null ? {} : { orderNumber }),
  });
  const orders = query.data?.pages.flatMap((page) => page.orders);
  const filtered = status !== '' || orderNumber !== null;
  const live = (query.data?.pages.length ?? 0) <= 1;

  function submitSearch(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = search.trim().replace(/^#/, '');
    if (value !== '' && !ORDER_NUMBER.test(value)) {
      setSearchError('Enter an order number, for example 331.');
      return;
    }
    setSearchError(null);
    setOrderNumber(value === '' ? null : value);
  }

  const columns: Column<OwnerOrder>[] = [
    { key: 'order', header: 'Order', cell: (o) => <span className="font-semibold">#{o.orderNumber}</span> },
    {
      key: 'placed',
      header: 'Placed',
      cell: (o) => <time dateTime={o.createdAt}>{dateTime.format(new Date(o.createdAt))}</time>,
    },
    { key: 'table', header: 'Table', cell: (o) => tableName(o.table) },
    { key: 'items', header: 'Items', align: 'right', cell: (o) => o.itemCount },
    { key: 'total', header: 'Total', align: 'right', cell: (o) => formatPrice(o.subtotal) },
    {
      key: 'status',
      header: 'Status',
      cell: (o) => <StatusBadge tone={STATUS_TONE[o.status]}>{STATUS_TEXT[o.status]}</StatusBadge>,
    },
    {
      key: 'payment',
      header: 'Payment',
      cell: (o) => (
        <StatusBadge tone={o.paymentStatus === 'PAID' ? 'success' : 'warning'}>
          {o.paymentStatus === 'PAID' ? 'Paid' : 'Unpaid'}
        </StatusBadge>
      ),
    },
    {
      key: 'details',
      header: 'Details',
      cell: (o) => (
        <Button
          variant="secondary"
          size="sm"
          aria-haspopup="dialog"
          aria-label={`View order #${String(o.orderNumber)}`}
          onClick={() => {
            setSelected(o);
          }}
        >
          <Icon name="eye" className="size-4" />
          View
        </Button>
      ),
    },
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Orders"
        title="All Orders"
        description="Every table order, newest first, with its current status and payment."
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
      <div className="flex flex-col gap-3 rounded-(--radius-card) border border-line bg-surface-raised p-3 shadow-(--shadow-card) sm:flex-row sm:items-start">
        <FormField label="Status" className="sm:w-52">
          <Select
            value={status}
            onChange={(event) => {
              const { value } = event.target;
              setStatus(isOrderStatus(value) ? value : '');
            }}
          >
            <option value="">All statuses</option>
            {ORDER_STATUSES.map((value) => (
              <option key={value} value={value}>
                {STATUS_TEXT[value]}
              </option>
            ))}
          </Select>
        </FormField>
        <form role="search" aria-label="Find an order" className="flex items-start gap-2" onSubmit={submitSearch}>
          <FormField label="Order number" error={searchError} className="flex-1 sm:w-44">
            <TextInput
              inputMode="numeric"
              maxLength={10}
              value={search}
              placeholder="331"
              onChange={(event) => {
                setSearch(event.target.value);
              }}
            />
          </FormField>
          <Button type="submit" variant="secondary" className="mt-6">
            <Icon name="search" className="size-4" />
            Find
          </Button>
        </form>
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
          message={orderErrorMessage(query.error, 'Please try again.', 'Your account can no longer see these orders.')}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <>
          <DataTable
            stickyFirstColumn
            caption="Orders"
            columns={columns}
            rows={orders}
            getRowKey={(o) => o.id}
            empty={
              <EmptyState
                icon="orders"
                title={filtered ? 'No matching orders' : 'No orders yet'}
                description={filtered ? 'Change the status or order number.' : 'Table orders appear here.'}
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
      <OrderDetailDialog
        order={selected}
        onClose={() => {
          setSelected(null);
        }}
      />
    </div>
  );
}
