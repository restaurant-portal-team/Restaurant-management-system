import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';

interface SectionCardProps {
  title: string;
  /** Heading level; pages own the single h1, sections default to h2. */
  as?: 'h2' | 'h3';
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  /** No body padding (tables, lists that draw their own rows). */
  flush?: boolean;
  className?: string;
  bodyClassName?: string;
}

/**
 * Card with a header row. min-w-0 lets it shrink inside grid/flex parents, so wide content (charts, tables)
 * scrolls inside the card instead of pushing the page wider than the viewport.
 */
export function SectionCard({
  title,
  as: Heading = 'h2',
  description,
  actions,
  children,
  flush = false,
  className,
  bodyClassName,
}: SectionCardProps) {
  return (
    <section
      className={cn(
        'min-w-0 rounded-(--radius-card) border border-line bg-surface-raised shadow-(--shadow-card)',
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-4 pt-3.5 sm:px-5">
        <div className="min-w-0">
          <Heading className="text-[0.9375rem] leading-snug font-semibold">{title}</Heading>
          {description ? <p className="mt-0.5 text-xs text-ink-muted">{description}</p> : null}
        </div>
        {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      <div className={cn(flush ? 'mt-3' : 'px-4 pt-3 pb-4 sm:px-5 sm:pb-5', bodyClassName)}>{children}</div>
    </section>
  );
}
