import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';

interface PageHeaderProps {
  title: string;
  /** Small context label above the title (e.g. "Owner workspace"). Use sparingly. */
  eyebrow?: string;
  /** One short line; omit when the title already says it. */
  description?: string;
  /** Primary page actions (buttons/links), right-aligned on wide screens. */
  actions?: ReactNode;
  className?: string;
}

/** Every page starts with exactly one PageHeader, which renders the page's single <h1>. */
export function PageHeader({ title, eyebrow, description, actions, className }: PageHeaderProps) {
  return (
    <header
      className={cn('flex animate-fade-up flex-col gap-3 sm:flex-row sm:items-end sm:justify-between', className)}
    >
      <div className="min-w-0">
        {eyebrow ? <p className="text-xs font-medium text-ink-muted">{eyebrow}</p> : null}
        <h1
          className={cn(
            'text-xl leading-tight font-semibold tracking-[-0.015em] text-balance sm:text-[1.375rem]',
            eyebrow && 'mt-0.5',
          )}
        >
          {title}
        </h1>
        {description ? <p className="mt-1 max-w-2xl text-sm text-pretty text-ink-muted">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap gap-2">{actions}</div> : null}
    </header>
  );
}
