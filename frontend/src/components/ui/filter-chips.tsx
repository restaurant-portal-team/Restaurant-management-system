import { cn } from '../../lib/cn';

export interface FilterOption<Value extends string> {
  value: Value;
  label: string;
  count?: number;
}

interface FilterChipsProps<Value extends string> {
  /** Accessible name of the group (e.g. "Filter ingredients"). */
  label: string;
  options: readonly FilterOption<Value>[];
  value: Value;
  onChange: (value: Value) => void;
  className?: string;
}

/**
 * Toggle-button filter group (aria-pressed): one active option, keyboard reachable with Tab and Space/Enter.
 * 32 px tall: above the WCAG 2.2 minimum target size while keeping list pages compact.
 */
export function FilterChips<Value extends string>({ label, options, value, onChange, className }: FilterChipsProps<Value>) {
  return (
    <div role="group" aria-label={label} className={cn('flex flex-wrap gap-1.5', className)}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => {
              onChange(option.value);
            }}
            className={cn(
              'inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[0.8125rem] font-medium',
              'transition-[background-color,border-color,color] duration-150',
              active
                ? 'border-brand-600/60 bg-brand-50 text-brand-800 dark:border-brand-400/50 dark:bg-brand-900/45 dark:text-brand-100'
                : 'border-line bg-surface-raised text-ink-muted hover:border-line-strong hover:text-ink',
            )}
          >
            {option.label}
            {option.count === undefined ? null : (
              <span
                className={cn(
                  'min-w-5 rounded-full px-1.5 text-center text-[0.6875rem] leading-4 tabular-nums',
                  active ? 'bg-brand-600/12 dark:bg-brand-300/15' : 'bg-surface-sunken',
                )}
              >
                {option.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
