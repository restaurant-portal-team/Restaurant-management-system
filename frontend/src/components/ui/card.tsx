import type { HTMLAttributes } from 'react';
import { cn } from '../../lib/cn';

export function Card({ className, ...props }: HTMLAttributes<HTMLElement>) {
  return (
    <section
      className={cn(
        'rounded-(--radius-card) border border-line bg-surface-raised p-4 shadow-(--shadow-card) sm:p-5',
        className,
      )}
      {...props}
    />
  );
}
