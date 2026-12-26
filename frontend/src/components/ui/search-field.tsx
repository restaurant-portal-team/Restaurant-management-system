import { useId } from 'react';
import { cn } from '../../lib/cn';
import { TextInput } from './form-field';
import { Icon } from './icon';

interface SearchFieldProps {
  /** Accessible label (visually hidden; the placeholder is only a hint). */
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
}

export function SearchField({ label, value, onChange, placeholder, className }: SearchFieldProps) {
  const id = useId();
  return (
    <div className={cn('relative w-full sm:w-64', className)}>
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <Icon
        name="search"
        className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-muted"
      />
      <TextInput
        id={id}
        type="search"
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        onChange={(event) => {
          onChange(event.target.value);
        }}
        className="pl-9"
      />
    </div>
  );
}
