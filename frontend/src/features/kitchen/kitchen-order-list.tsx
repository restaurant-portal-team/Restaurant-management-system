import type { ReactNode, RefObject } from 'react';
import { Button } from '../../components/ui/button';
import { Icon, type IconName } from '../../components/ui/icon';
import { PageHeader } from '../../components/ui/page-header';
import { EmptyState, ErrorState, Skeleton } from '../../components/ui/states';
import { cn } from '../../lib/cn';
import type { KitchenListStatus, KitchenOrder } from './kitchen-api';
import { kitchenErrorMessage, useNow } from './kitchen-shared';
import { useKitchenQueue } from './use-kitchen';

interface KitchenOrderListProps {
  status: KitchenListStatus;
  title: string;
  description: string;
  listLabel: string;
  empty: { icon: IconName; title: string; description: string };
  notice?: string | null;
  problem?: string | null;
  onDismiss?: () => void;
  headingRef?: RefObject<HTMLHeadingElement | null>;
  renderOrder: (order: KitchenOrder, now: number) => ReactNode;
}

/** Page frame shared by the three kitchen lists: header, polling, messages and loading / error / empty states. */
export function KitchenOrderList({
  status,
  title,
  description,
  listLabel,
  empty,
  notice = null,
  problem = null,
  onDismiss,
  headingRef,
  renderOrder,
}: KitchenOrderListProps) {
  const queue = useKitchenQueue(status);
  const now = useNow();
  const orders = queue.data ?? [];

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Kitchen"
        title={title}
        description={description}
        actions={
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-2 text-sm text-ink-muted">
              <span aria-hidden="true" className="size-2 rounded-full bg-success animate-pulse-dot" />
              Updates every 10 seconds
            </span>
            <Button
              variant="secondary"
              disabled={queue.isFetching}
              onClick={() => {
                void queue.refetch();
              }}
            >
              <Icon name="refresh" className={cn('size-4', queue.isFetching && 'motion-safe:animate-spin')} />
              Refresh
            </Button>
          </div>
        }
      />

      <p
        role="status"
        aria-live="polite"
        className={cn('text-sm text-success', notice ? 'animate-fade-up' : 'sr-only')}
      >
        {notice}
      </p>
      {problem !== null && (
        <div
          role="alert"
          className="flex animate-fade-up items-start gap-3 rounded-2xl border border-danger/30 bg-danger/8 p-4 text-sm"
        >
          <Icon name="alert" className="mt-0.5 size-5 shrink-0 text-danger" />
          <p className="flex-1">{problem}</p>
          <button
            type="button"
            className="rounded-lg px-2 text-ink-muted hover:text-ink focus-visible:outline-2"
            aria-label="Dismiss message"
            onClick={() => {
              onDismiss?.();
            }}
          >
            <Icon name="close" className="size-4" />
          </button>
        </div>
      )}

      <h2 ref={headingRef} tabIndex={-1} className="sr-only">
        {listLabel} ({orders.length})
      </h2>

      {queue.isPending ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-busy="true">
          <span className="sr-only" role="status">
            Loading orders
          </span>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-64" />
          ))}
        </div>
      ) : queue.isError && queue.data === undefined ? (
        <ErrorState
          title="Orders could not be loaded"
          message={kitchenErrorMessage(queue.error, 'Please try again.')}
          onRetry={() => {
            void queue.refetch();
          }}
        />
      ) : orders.length === 0 ? (
        <EmptyState icon={empty.icon} title={empty.title} description={empty.description} />
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{orders.map((order) => renderOrder(order, now))}</ul>
      )}
      {queue.isError && queue.data !== undefined && (
        <p className="text-sm text-ink-muted" role="status">
          Could not refresh the list. Showing the last loaded orders.
        </p>
      )}
    </div>
  );
}
