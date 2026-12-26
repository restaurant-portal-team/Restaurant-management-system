import { Button } from '../../components/ui/button';
import { type Column, DataTable } from '../../components/ui/data-table';
import { Icon } from '../../components/ui/icon';
import { PageHeader } from '../../components/ui/page-header';
import { EmptyState, ErrorState, Skeleton } from '../../components/ui/states';
import { StatusBadge } from '../../components/ui/status-badge';
import { cn } from '../../lib/cn';
import { orderErrorMessage } from '../kitchen/kitchen-shared';
import { LoadMore } from './load-more';
import { tableName } from './order-api';
import { STATUS_TEXT, STATUS_TONE } from './order-status';
import type { StaffOrder } from './order-views-api';
import { useStaffOrders } from './use-order-views';

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

interface OrderHistoryProps {
  eyebrow: string;
  title: string;
  description: string;
  caption: string;
  empty: string;
  /** Waiter page: marks the orders this waiter served. */
  showServedByMe?: boolean;
}

/** Finished orders of the last 7 days (D4), newest first. Read only, refreshed on demand. */
export function OrderHistory({
  eyebrow,
  title,
  description,
  caption,
  empty,
  showServedByMe = false,
}: OrderHistoryProps) {
  const query = useStaffOrders('history');
  const orders = query.data?.pages.flatMap((page) => page.orders);

  const columns: Column<StaffOrder>[] = [
    { key: 'order', header: 'Order', cell: (o) => <span className="font-semibold">#{o.orderNumber}</span> },
    { key: 'table', header: 'Table', cell: (o) => tableName(o.table) },
    {
      key: 'dishes',
      header: 'Dishes',
      className: 'max-w-xs whitespace-normal',
      cell: (o) => (
        <ul className="space-y-1">
          {o.items.map((item, index) => (
            <li key={`${item.name}-${String(index)}`} className="break-words">
              {item.quantity} × {item.name}
              {item.instructions === null ? null : (
                <span className="block text-xs text-ink-muted italic">Note: {item.instructions}</span>
              )}
            </li>
          ))}
        </ul>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      cell: (o) => <StatusBadge tone={STATUS_TONE[o.status]}>{STATUS_TEXT[o.status]}</StatusBadge>,
    },
    {
      key: 'finished',
      header: 'Finished',
      cell: (o) => {
        const at = o.servedAt ?? o.cancelledAt ?? o.createdAt;
        return <time dateTime={at}>{dateTime.format(new Date(at))}</time>;
      },
    },
    ...(showServedByMe
      ? [
          {
            key: 'mine',
            header: 'Served by',
            cell: (o: StaffOrder) => (o.servedByMe ? <span className="font-medium">You</span> : 'Another waiter'),
          },
        ]
      : []),
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow={eyebrow}
        title={title}
        description={description}
        actions={
          <Button variant="secondary" disabled={query.isFetching} onClick={() => void query.refetch()}>
            <Icon name="refresh" className={cn('size-4', query.isFetching && 'motion-safe:animate-spin')} />
            Refresh
          </Button>
        }
      />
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
            caption={caption}
            columns={columns}
            rows={orders}
            getRowKey={(o) => o.id}
            empty={<EmptyState icon="history" title="No orders yet" description={empty} />}
          />
          <LoadMore query={query} />
          {query.isError && !query.isFetchNextPageError ? (
            <p className="text-sm text-ink-muted" role="status">
              Could not refresh the list. Showing the last loaded orders.
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
