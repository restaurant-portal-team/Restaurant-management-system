import type { ButtonHTMLAttributes } from 'react';
import { cn } from '../../lib/cn';
import { Icon, type IconName } from './icon';

interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  icon: IconName;
  /** Required accessible name; also shown as the native tooltip. */
  label: string;
  tone?: 'default' | 'danger';
  size?: 'sm' | 'md';
}

/** Icon-only button: always named (aria-label + title), 32/36 px target, the same states as Button. */
export function IconButton({
  icon,
  label,
  tone = 'default',
  size = 'md',
  className,
  type = 'button',
  ...props
}: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={cn(
        'inline-grid shrink-0 place-items-center rounded-lg transition-colors duration-150',
        'disabled:cursor-not-allowed disabled:opacity-50',
        size === 'sm' ? 'size-8' : 'size-9',
        tone === 'danger'
          ? 'text-danger hover:bg-danger/10 active:bg-danger/15'
          : 'text-ink-muted hover:bg-surface-sunken hover:text-ink active:bg-line',
        className,
      )}
      {...props}
    >
      <Icon name={icon} className="size-4" />
    </button>
  );
}
