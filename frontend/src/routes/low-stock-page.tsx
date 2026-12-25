import { useRef } from 'react';
import { Button } from '../components/ui/button';
import { Icon } from '../components/ui/icon';
import { LiveIndicator } from '../components/ui/live-indicator';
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
    <div className="space-y-5">
      <PageHeader
        eyebrow="Inventory"
        title="Low Stock Alerts"
        description="Ingredients out of stock or below their minimum. An alert ends by itself once stock is back at the minimum; marking it read only clears the bell."
        actions={
          <div className="flex flex-wrap items-center gap-3">
            <LiveIndicator>Updates every 30 seconds</LiveIndicator>
            <Button variant="secondary" disabled={query.isFetching} onClick={() => void query.refetch()}>
              <Icon name="refresh" className={cn('size-4', query.isFetching && 'motion-safe:animate-spin')} />
              Refresh
            </Button>
          </div>
        }
      />
      {markRead.isError ? (
        <p role="alert" className="rounded-lg border border-danger/30 bg-danger/6 px-3 py-2.5 text-[0.8125rem]">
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
          <div className="flex min-h-9 flex-wrap items-center justify-between gap-3">
            <h2 id="open-alerts" ref={heading} tabIndex={-1} className="text-base font-semibold">
              {out} out of stock, {alerts.length - out} low
            </h2>
            {unread.length > 0 ? (
              <Button
                variant="secondary"
                size="sm"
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
          <div className="overflow-hidden rounded-(--radius-card) border border-line bg-surface-raised shadow-(--shadow-card)">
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
