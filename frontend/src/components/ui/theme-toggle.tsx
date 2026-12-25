import { useId } from 'react';
import { cn } from '../../lib/cn';
import { setThemePreference, type ThemePreference, useThemePreference } from '../../lib/theme';
import { Icon, type IconName } from './icon';

const OPTIONS: { value: ThemePreference; label: string; icon: IconName }[] = [
  { value: 'light', label: 'Light theme', icon: 'sun' },
  { value: 'dark', label: 'Dark theme', icon: 'moon' },
  { value: 'system', label: 'System theme', icon: 'monitor' },
];

/**
 * F20 theme control for every layout (public, guest, authentication and staff). A native radio group: Tab reaches the
 * selected option, arrow keys change it, and screen readers announce "Colour theme" with the three choices.
 */
export function ThemeToggle({ className }: { className?: string }) {
  const name = useId();
  const preference = useThemePreference();
  return (
    <fieldset className={cn('flex shrink-0 rounded-lg border border-line bg-surface-sunken p-0.5', className)}>
      <legend className="sr-only">Colour theme</legend>
      {OPTIONS.map((option) => (
        <label
          key={option.value}
          title={option.label}
          className={cn(
            'grid size-7 cursor-pointer place-items-center rounded-md text-ink-muted transition-colors',
            'hover:text-ink has-checked:bg-surface-raised has-checked:text-ink has-checked:shadow-(--shadow-card)',
            'has-focus-visible:outline-2 has-focus-visible:outline-offset-1 has-focus-visible:outline-brand-500',
            'motion-reduce:transition-none',
          )}
        >
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={preference === option.value}
            onChange={() => {
              setThemePreference(option.value);
            }}
            className="sr-only"
          />
          <Icon name={option.icon} className="size-3.5" />
          <span className="sr-only">{option.label}</span>
        </label>
      ))}
    </fieldset>
  );
}
