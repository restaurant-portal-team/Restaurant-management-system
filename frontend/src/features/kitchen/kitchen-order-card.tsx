import { type ReactNode } from 'react';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Icon, type IconName } from '../../components/ui/icon';
import { Spinner } from '../../components/ui/spinner';
import { StatusBadge, type StatusTone } from '../../components/ui/status-badge';
import { cn } from '../../lib/cn';
import { DishThumbnail } from '../images/dish-thumbnail';
import { type KitchenOrder, kitchenTableName, waitingText } from './kitchen-api';

const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });

/** What a ticket shows; the kitchen and waiter (F14) order types both fit. */
type TicketOrder = Pick<KitchenOrder, 'id' | 'orderNumber' | 'table' | 'items'>;

interface KitchenOrderCardProps {
  order: TicketOrder;
  now: number;
  badge: { tone: StatusTone; text: string };
  /** The moment this list counts from: placed, started or ready. */
  timing: { label: string; since: string; verb: string; late?: boolean };
  /** Waiter tickets show the table large: it is where the food goes. */
  prominentTable?: boolean;
  children?: ReactNode;
}

/** One order ticket, shared by New Orders (F12), Preparing and Ready (F13) and Ready to Serve (F14). Notes are rendered as plain text. */
export function KitchenOrderCard({
  order,
  now,
  badge,
  timing,
  prominentTable = false,
  children,
}: KitchenOrderCardProps) {
  const titleId = `kitchen-order-${order.id}`;
  const elapsed = waitingText(timing.since, now);
  return (
    <li className="animate-fade-up">
      <Card className="flex h-full flex-col gap-4 p-5" aria-labelledby={titleId} role="region">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 id={titleId} className="font-display text-xl font-semibold tracking-tight">
              Order #{order.orderNumber}
            </h3>
            <p
              className={cn(
                'mt-1 flex items-center gap-1.5',
                prominentTable ? 'text-lg font-semibold' : 'text-sm text-ink-muted',
              )}
            >
              <Icon name="table" className="size-4 shrink-0" />
              {kitchenTableName(order.table)}
            </p>
          </div>
          <StatusBadge tone={badge.tone}>{badge.text}</StatusBadge>
        </div>

        <p className="flex items-center gap-1.5 text-sm text-ink-muted">
          <Icon name="clock" className="size-4" />
          <span>
            {timing.label} <time dateTime={timing.since}>{timeFormat.format(new Date(timing.since))}</time>
            {' · '}
            <span className={cn(timing.late === true && 'font-medium text-danger')}>
              {elapsed === 'Just now' ? 'just now' : `${timing.verb} ${elapsed}`}
            </span>
          </span>
        </p>

        <ul aria-label={`Dishes in order #${String(order.orderNumber)}`} className="flex-1 space-y-2">
          {order.items.map((item, index) => (
            <li key={`${item.name}-${String(index)}`} className="rounded-xl bg-surface-sunken px-3 py-2">
              <p className="flex items-center gap-2">
                <span className="min-w-8 font-display text-lg font-semibold text-brand">{item.quantity}×</span>
                {/* Maintenance Phase 3 (D5): compact, lazy thumbnail only when the dish has a published image. */}
                {item.imageUrl ? <DishThumbnail url={item.imageUrl} className="size-9 rounded-lg" /> : null}
                <span className="font-medium">{item.name}</span>
              </p>
              {item.instructions !== null && (
                <p className="mt-1 ml-10 text-sm break-words text-ink-muted italic">Note: {item.instructions}</p>
              )}
            </li>
          ))}
        </ul>

        {children}
      </Card>
    </li>
  );
}

interface KitchenActionButtonProps {
  label: string;
  busyLabel: string;
  ariaLabel: string;
  icon: IconName;
  busy: boolean;
  onAction: () => void;
}

export function KitchenActionButton({ label, busyLabel, ariaLabel, icon, busy, onAction }: KitchenActionButtonProps) {
  return (
    <Button
      // aria-disabled (not disabled) while busy: a disabled button drops keyboard focus to <body>.
      aria-disabled={busy}
      className={cn('w-full', busy && 'cursor-wait opacity-80')}
      aria-label={ariaLabel}
      onClick={() => {
        if (!busy) onAction();
      }}
    >
      {busy ? <Spinner className="size-4" label={busyLabel} /> : <Icon name={icon} className="size-4" />}
      {busy ? `${busyLabel}…` : label}
    </Button>
  );
}
