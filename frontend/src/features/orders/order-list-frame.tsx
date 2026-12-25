import type { ReactNode, RefObject } from 'react';
import { Button } from '../../components/ui/button';
import { Icon, type IconName } from '../../components/ui/icon';
import { LiveIndicator } from '../../components/ui/live-indicator';
import { PageHeader } from '../../components/ui/page-header';
import { EmptyState, ErrorState, Skeleton } from '../../components/ui/states';
import { cn } from '../../lib/cn';
import { useNow } from '../kitchen/kitchen-shared';

/** The parts of a polled order query the frame needs. `orders` stays defined while a background refresh runs or fails. */
export interface OrderListQuery<T> {
  orders: T[] | undefined;
  error: unknown;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  refetch: () => void;
}

export interface OrderListText {
  title: string;
  description: string;
  listLabel: string;
  empty: { icon: IconName; title: string; description: string };
}

export interface OrderListMessages {
  notice?: string | null;
  problem?: string | null;
  onDismiss?: () => void;
  headingRef?: RefObject<HTMLHeadingElement | null>;
}

interface OrderListFrameProps<T> extends OrderListText, OrderListMessages {
  eyebrow: string;
  queue: OrderListQuery<T>;
  errorMessage: (error: unknown, fallback: string) => string;
  /** Shown above the list, e.g. a truncation notice. */
  banner?: ReactNode;
  /** Replaces the number in the list heading, e.g. "100+". */
  countText?: string;
  renderOrder: (order: T, now: number) => ReactNode;
}

/** Page frame shared by the kitchen (F12, F13) and waiter (F14) lists: header, messages, loading / error / empty states. */
export function OrderListFrame<T>({
  eyebrow,
  title,
  description,
  listLabel,
  empty,
  queue,
  errorMessage,
  notice = null,
  problem = null,
  onDismiss,
  headingRef,
  banner,
  countText,
  renderOrder,
}: OrderListFrameProps<T>) {
  const now = useNow();
  const orders = queue.orders ?? [];

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow={eyebrow}
        title={title}
        description={description}
        actions={
          <div className="flex items-center gap-3">
            <LiveIndicator>Updates every 10 seconds</LiveIndicator>
            <Button
              variant="secondary"
              disabled={queue.isFetching}
              onClick={() => {
                queue.refetch();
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
          className="flex animate-fade-up items-start gap-2.5 rounded-lg border border-danger/30 bg-danger/8 px-3 py-2.5 text-[0.8125rem]"
        >
          <Icon name="alert" className="mt-px size-4 shrink-0 text-danger" />
          <p className="flex-1">{problem}</p>
          <button
            type="button"
            className="-my-1 grid size-7 shrink-0 place-items-center rounded-md text-ink-muted hover:bg-danger/10 hover:text-ink"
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
        {listLabel} ({countText ?? orders.length})
      </h2>

      {banner}
      {queue.isPending ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4" aria-busy="true">
          <span className="sr-only" role="status">
            Loading orders
          </span>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-56" />
          ))}
        </div>
      ) : queue.isError && queue.orders === undefined ? (
        <ErrorState
          title="Orders could not be loaded"
          message={errorMessage(queue.error, 'Please try again.')}
          onRetry={() => {
            queue.refetch();
          }}
        />
      ) : orders.length === 0 ? (
        <EmptyState icon={empty.icon} title={empty.title} description={empty.description} />
      ) : (
        <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">{orders.map((order) => renderOrder(order, now))}</ul>
      )}
      {queue.isError && queue.orders !== undefined && (
        <p className="text-sm text-ink-muted" role="status">
          Could not refresh the list. Showing the last loaded orders.
        </p>
      )}
    </div>
  );
}
