import type { ButtonHTMLAttributes } from 'react';
import { cn } from '../../lib/cn';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'sm' | 'md' | 'lg';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  /** sm 32 px (tables, toolbars), md 36 px (default), lg 44 px (touch-first: customer and mobile primary actions). */
  size?: Size;
}

const variants: Record<Variant, string> = {
  primary:
    'bg-brand-600 text-white shadow-sm hover:bg-brand-700 active:bg-brand-800 ' +
    'disabled:bg-brand-600/45 disabled:shadow-none dark:disabled:bg-brand-700/45',
  secondary:
    'border border-line bg-surface-raised text-ink shadow-xs hover:border-line-strong hover:bg-surface-sunken ' +
    'active:bg-line disabled:text-ink-muted disabled:hover:border-line disabled:hover:bg-surface-raised',
  ghost: 'text-ink-muted hover:bg-surface-sunken hover:text-ink active:bg-line disabled:hover:bg-transparent',
  danger:
    'border border-danger/35 bg-surface-raised text-danger hover:border-danger/60 hover:bg-danger/8 ' +
    'active:bg-danger/12 disabled:hover:bg-surface-raised',
};

const sizes: Record<Size, string> = {
  sm: 'h-8 gap-1.5 px-2.5 text-[0.8125rem]',
  md: 'h-9 gap-2 px-3.5 text-sm',
  lg: 'h-11 gap-2 px-4 text-sm',
};

/** The one button of the design system: every state (hover, focus-visible, active, loading, disabled) lives here. */
export function Button({ variant = 'primary', size = 'md', className, type = 'button', ...props }: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-lg font-medium whitespace-nowrap select-none',
        'transition-[background-color,border-color,color,box-shadow,transform] duration-150 ease-out',
        'active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-70 disabled:active:scale-100',
        'motion-reduce:active:scale-100',
        sizes[size],
        variants[variant],
        className,
      )}
      {...props}
    />
  );
}
