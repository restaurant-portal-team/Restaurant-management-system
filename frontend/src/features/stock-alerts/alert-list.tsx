import { Link } from 'react-router';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { StatusBadge } from '../../components/ui/status-badge';
import { cn } from '../../lib/cn';
import { dateTime } from '../billing/format';
import { STATUS_LABEL } from '../ingredients/ingredients-api';
import { BASE_SYMBOL, formatQuantity } from '../ingredients/quantity-input';
import type { StockAlert } from './stock-alerts-api';

const RESTOCK_PATH = '/owner/inventory/adjustments';

interface AlertListProps {
  /** In server order: out of stock first. */
  alerts: readonly StockAlert[];
  busy: boolean;
  onRead: (alert: StockAlert) => void;
  /** Called when a Restock link is followed (the bell panel closes). */
  onNavigate?: () => void;
}

export function AlertList({ alerts, busy, onRead, onNavigate }: AlertListProps) {
  return (
    <ul className="divide-y divide-line">
      {alerts.map((alert) => {
        const unit = BASE_SYMBOL[alert.unit];
        return (
          <li
            key={alert.id}
            className={cn(
              'flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 transition-colors',
              !alert.isRead && 'bg-brand-500/6 shadow-[inset_3px_0_0_var(--color-brand-500)]',
            )}
          >
            <div className="min-w-0 flex-1 basis-56">
              <p className="flex flex-wrap items-center gap-2">
                <span className={cn('break-words', alert.isRead ? 'font-medium' : 'font-semibold')}>
                  {alert.ingredientName}
                </span>
                <StatusBadge tone={alert.stockStatus === 'OUT_OF_STOCK' ? 'danger' : 'warning'}>
                  {STATUS_LABEL[alert.stockStatus]}
                </StatusBadge>
                {alert.isRead ? null : (
                  <span className="text-xs font-semibold text-brand-700 dark:text-brand-200">New</span>
                )}
              </p>
              <p className="mt-0.5 text-[0.8125rem] text-ink-muted">
                {formatQuantity(alert.stockQuantity)} {unit} left, minimum {formatQuantity(alert.minimumStock)} {unit}
              </p>
              <p className="mt-0.5 text-xs text-ink-muted">
                Since <time dateTime={alert.openedAt}>{dateTime.format(new Date(alert.openedAt))}</time>
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {alert.isRead ? null : (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  aria-label={`Mark ${alert.ingredientName} as read`}
                  onClick={() => {
                    onRead(alert);
                  }}
                >
                  <Icon name="check" className="size-4" />
                  Mark read
                </Button>
              )}
              <Link
                to={RESTOCK_PATH}
                onClick={onNavigate}
                aria-label={`Restock ${alert.ingredientName}`}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-surface-raised px-3 text-[0.8125rem] font-medium shadow-xs transition-colors hover:border-line-strong hover:bg-surface-sunken"
              >
                <Icon name="plus" className="size-4" />
                Restock
              </Link>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
