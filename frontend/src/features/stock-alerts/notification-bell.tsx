import { useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { Spinner } from '../../components/ui/spinner';
import { AlertList } from './alert-list';
import { alertErrorMessage } from './stock-alerts-api';
import { useMarkAlertsRead, useStockAlertCounts, useStockAlerts } from './use-stock-alerts';

const ALERTS_PATH = '/owner/inventory/alerts';

/** F17 owner header bell: unread badge and a panel with the open alerts. Hiding it for others is UX only. */
export function NotificationBell() {
  const { pathname } = useLocation();
  // Remembers the path it was opened on, so any navigation closes the panel.
  const [openedAt, setOpenedAt] = useState<string | null>(null);
  const open = openedAt === pathname;
  const counts = useStockAlertCounts();
  const unread = counts.data?.unreadCount ?? 0;
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && root.current?.contains(event.target) === false) setOpenedAt(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpenedAt(null);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div ref={root} className="sm:relative">
      <button
        ref={button}
        type="button"
        aria-label={unread > 0 ? `Low stock alerts, ${String(unread)} unread` : 'Low stock alerts'}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          setOpenedAt(open ? null : pathname);
          if (!open) void counts.refetch();
        }}
        className="relative grid size-9 place-items-center rounded-lg text-ink transition-colors hover:bg-surface-sunken"
      >
        <Icon name="bell" />
        {unread > 0 ? (
          <span
            aria-hidden="true"
            className="absolute -top-0.5 -right-0.5 min-w-[1.125rem] rounded-full bg-brand-600 px-1 text-center text-[0.625rem] leading-[1.125rem] font-semibold text-white tabular-nums ring-2 ring-surface"
          >
            {unread > 99 ? '99+' : unread}
          </span>
        ) : null}
      </button>
      {open ? (
        <section
          id={panelId}
          aria-label="Low stock alerts"
          className="absolute inset-x-3 top-full z-40 mt-2 flex max-h-[min(32rem,calc(100dvh-6rem))] animate-fade-up flex-col overflow-hidden rounded-(--radius-card) border border-line bg-surface-raised shadow-(--shadow-card) motion-reduce:animate-none sm:inset-x-auto sm:right-0 sm:w-[26rem]"
        >
          <PanelContent
            onNavigate={() => {
              setOpenedAt(null);
            }}
          />
        </section>
      ) : null}
    </div>
  );
}

function PanelContent({ onNavigate }: { onNavigate: () => void }) {
  const query = useStockAlerts();
  const markRead = useMarkAlertsRead();
  const heading = useRef<HTMLHeadingElement>(null);
  const alerts = query.data?.alerts;
  const unread = alerts?.filter((a) => !a.isRead) ?? [];

  // The pressed button disappears after marking, so the focus moves to the panel heading.
  const read = (seen: typeof unread) => {
    markRead.mutate(seen, { onSuccess: () => heading.current?.focus() });
  };

  return (
    <>
      <div className="flex min-h-14 items-center justify-between gap-3 border-b border-line px-4 py-2">
        <h2 ref={heading} tabIndex={-1} className="font-display font-semibold">
          Low stock alerts
        </h2>
        {unread.length > 0 ? (
          <Button
            variant="ghost"
            className="h-11"
            disabled={markRead.isPending}
            onClick={() => {
              read(unread);
            }}
          >
            Mark all read
          </Button>
        ) : null}
      </div>
      {markRead.isError ? (
        <p role="alert" className="border-b border-line px-4 py-3 text-sm text-danger">
          Not marked as read. {alertErrorMessage(markRead.error)}
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {query.isPending ? (
          <div className="grid min-h-32 place-items-center">
            <Spinner label="Loading alerts" />
          </div>
        ) : alerts === undefined ? (
          <div role="alert" className="space-y-3 px-4 py-6 text-center text-sm">
            <p>Alerts could not be loaded. {alertErrorMessage(query.error)}</p>
            <Button variant="secondary" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </div>
        ) : alerts.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-ink-muted">
            No low stock. Every ingredient is at or above its minimum.
          </p>
        ) : (
          <AlertList
            alerts={alerts}
            busy={markRead.isPending}
            onRead={(alert) => {
              read([alert]);
            }}
            onNavigate={onNavigate}
          />
        )}
      </div>
      <Link
        to={ALERTS_PATH}
        onClick={onNavigate}
        className="flex min-h-12 items-center justify-center border-t border-line text-sm font-medium transition-colors hover:bg-surface-sunken"
      >
        View all alerts
      </Link>
    </>
  );
}
