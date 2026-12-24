import { useRef } from 'react';
import { Button } from '../components/ui/button';
import { Icon } from '../components/ui/icon';
import { PageHeader } from '../components/ui/page-header';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/states';
import { AlertList } from '../features/stock-alerts/alert-list';
import { alertErrorMessage, type StockAlert } from '../features/stock-alerts/stock-alerts-api';
import { useMarkAlertsRead, useStockAlerts } from '../features/stock-alerts/use-stock-alerts';
import { cn } from '../lib/cn';

/** F17: every ingredient that is out of stock or below its minimum. Only new stock (or a new minimum) ends an alert. */
export function LowStockPage() {
  const query = useStockAlerts();
  const markRead = useMarkAlertsRead();
  const heading = useRef<HTMLHeadingElement>(null);
  const alerts = query.data?.alerts;
  const unread = alerts?.filter((a) => !a.isRead) ?? [];
  const out = alerts?.filter((a) => a.stockStatus === 'OUT_OF_STOCK').length ?? 0;

  // The pressed button disappears after marking, so the focus moves to the list heading.
  const read = (seen: StockAlert[]) => {
    markRead.mutate(seen, { onSuccess: () => heading.current?.focus() });
  };

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Inventory"
        title="Low Stock Alerts"
        description="Ingredients that are out of stock or below their minimum. An alert ends by itself when the stock is back at the minimum; marking it as read only clears the bell."
        actions={
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm text-ink-muted">Updates every 30 seconds</span>
            <Button variant="secondary" disabled={query.isFetching} onClick={() => void query.refetch()}>
              <Icon name="refresh" className={cn('size-4', query.isFetching && 'motion-safe:animate-spin')} />
              Refresh
            </Button>
          </div>
        }
      />
      {markRead.isError ? (
        <p role="alert" className="rounded-xl border border-danger/30 bg-danger/6 px-4 py-3 text-sm">
          The alerts were not marked as read. {alertErrorMessage(markRead.error)}
        </p>
      ) : null}

      {query.isPending ? (
        <div className="space-y-3" aria-busy="true">
          <span className="sr-only" role="status">
            Loading alerts
          </span>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-20" />
          ))}
        </div>
      ) : alerts === undefined ? (
        <ErrorState
          title="Alerts could not be loaded"
          message={alertErrorMessage(query.error)}
          onRetry={() => void query.refetch()}
        />
      ) : alerts.length === 0 ? (
        <EmptyState
          icon="checkCircle"
          title="No low stock"
          description="Every ingredient is at or above its minimum. Alerts appear here automatically."
        />
      ) : (
        <section aria-labelledby="open-alerts" className="space-y-3">
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-3">
            <h2 id="open-alerts" ref={heading} tabIndex={-1} className="font-display text-xl font-semibold">
              {out} out of stock, {alerts.length - out} low
            </h2>
            {unread.length > 0 ? (
              <Button
                variant="secondary"
                className="h-11"
                disabled={markRead.isPending}
                onClick={() => {
                  read(unread);
                }}
              >
                <Icon name="check" className="size-4" />
                Mark all read
              </Button>
            ) : null}
          </div>
          <div className="overflow-hidden rounded-(--radius-card) border border-line bg-surface-raised">
            <AlertList
              alerts={alerts}
              busy={markRead.isPending}
              onRead={(alert) => {
                read([alert]);
              }}
            />
          </div>
          {query.isError ? (
            <p className="text-sm text-ink-muted" role="status">
              Could not refresh the list. Showing the last loaded alerts.
            </p>
          ) : null}
        </section>
      )}
    </div>
  );
}
