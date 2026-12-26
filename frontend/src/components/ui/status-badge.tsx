import { cn } from '../../lib/cn';

export type StatusTone = 'success' | 'warning' | 'danger' | 'info' | 'brand' | 'neutral' | 'inactive';

const tones: Record<StatusTone, { badge: string; dot: string }> = {
  success: { badge: 'bg-success/12 text-success', dot: 'bg-success' },
  warning: { badge: 'bg-warning/12 text-warning', dot: 'bg-warning' },
  danger: { badge: 'bg-danger/12 text-danger', dot: 'bg-danger' },
  info: { badge: 'bg-info/12 text-info', dot: 'bg-info' },
  brand: { badge: 'bg-brand-50 text-brand-800 dark:bg-brand-900/45 dark:text-brand-100', dot: 'bg-brand-600 dark:bg-brand-400' },
  neutral: { badge: 'bg-surface-sunken text-ink-muted', dot: 'bg-ink-muted animate-pulse-dot' },
  /** Static (no pulse): e.g. a deactivated account. */
  inactive: { badge: 'bg-surface-sunken text-ink-muted', dot: 'bg-ink-muted' },
};

interface StatusBadgeProps {
  tone: StatusTone;
  children: string;
}

export function StatusBadge({ tone, children }: StatusBadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex h-[1.375rem] items-center gap-1.5 rounded-full px-2 text-[0.6875rem] font-semibold whitespace-nowrap',
        tones[tone].badge,
      )}
    >
      <span className={cn('size-1.5 rounded-full', tones[tone].dot)} aria-hidden="true" />
      {children}
    </span>
  );
}
