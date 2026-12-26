import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { Icon, type IconName } from './icon';

export type StatTone = 'brand' | 'success' | 'warning' | 'danger' | 'info' | 'neutral';

const chip: Record<StatTone, string> = {
  brand: 'bg-brand-50 text-brand-700 dark:bg-brand-900/45 dark:text-brand-200',
  success: 'bg-success/12 text-success',
  warning: 'bg-warning/12 text-warning',
  danger: 'bg-danger/12 text-danger',
  info: 'bg-info/12 text-info',
  neutral: 'bg-surface-sunken text-ink-muted',
};

interface StatCardProps {
  label: string;
  value: ReactNode;
  icon?: IconName;
  tone?: StatTone;
  /** One short supporting line (e.g. "Waiting for a waiter"). */
  hint?: ReactNode;
  /** Trend or comparison row (e.g. a change badge and the previous value). */
  footer?: ReactNode;
  /** h3: the label becomes a heading and the tile a <section> (for pages that outline their figures). */
  labelAs?: 'p' | 'h3';
  className?: string;
}

/** KPI tile shared by the owner, kitchen and waiter dashboards. The value is the visual anchor. */
export function StatCard({ label, value, icon, tone = 'brand', hint, footer, labelAs = 'p', className }: StatCardProps) {
  const Root = labelAs === 'h3' ? 'section' : 'div';
  const Label = labelAs;
  return (
    <Root
      className={cn(
        'flex min-w-0 animate-fade-up flex-col rounded-(--radius-card) border border-line bg-surface-raised p-4',
        'shadow-(--shadow-card) motion-reduce:animate-none',
        className,
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <Label className="text-[0.8125rem] font-medium text-ink-muted">{label}</Label>
        {icon ? (
          <span className={cn('grid size-8 shrink-0 place-items-center rounded-lg', chip[tone])}>
            <Icon name={icon} className="size-4" />
          </span>
        ) : null}
      </div>
      <p className="mt-1 text-2xl leading-tight font-semibold tracking-[-0.02em] tabular-nums">{value}</p>
      {hint ? <p className="mt-1 text-xs text-ink-muted">{hint}</p> : null}
      {footer ? <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">{footer}</div> : null}
    </Root>
  );
}
