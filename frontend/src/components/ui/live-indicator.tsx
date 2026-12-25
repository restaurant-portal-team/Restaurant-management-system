import { cn } from '../../lib/cn';

/** "Updates every N seconds" note with a status dot: pulsing while polling, static when paused. */
export function LiveIndicator({ live = true, children }: { live?: boolean; children: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap text-ink-muted">
      <span
        className={cn('size-1.5 shrink-0 rounded-full', live ? 'bg-success motion-safe:animate-pulse-dot' : 'bg-ink-muted')}
        aria-hidden="true"
      />
      {children}
    </span>
  );
}
