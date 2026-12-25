import {
  cloneElement,
  type InputHTMLAttributes,
  isValidElement,
  type ReactElement,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  useId,
} from 'react';
import { cn } from '../../lib/cn';

const controlClasses =
  'block h-9 w-full rounded-lg border border-line bg-surface-raised px-3 text-sm text-ink shadow-xs ' +
  'transition-[border-color,box-shadow] duration-150 placeholder:text-ink-muted/80 hover:border-line-strong ' +
  'focus:border-brand-500 focus:ring-3 focus:ring-brand-500/15 focus:outline-none ' +
  'disabled:cursor-not-allowed disabled:bg-surface-sunken disabled:opacity-70 aria-invalid:border-danger ' +
  'aria-invalid:focus:ring-danger/15';

export function TextInput({ className, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cn(controlClasses, className)} {...props} />;
}

export function Textarea({ className, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(controlClasses, 'h-auto min-h-20 resize-y py-2 leading-relaxed', className)} {...props} />;
}

export function Select({ className, children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select className={cn(controlClasses, 'pr-9', className)} {...props}>
      {children}
    </select>
  );
}

interface ControlProps {
  id?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
  required?: boolean;
}

interface FormFieldProps {
  label: string;
  /** Exactly one control (TextInput, Select, textarea, ...). It receives id, aria-describedby and aria-invalid. */
  children: ReactElement<ControlProps>;
  hint?: string;
  /** Client-side message only; the server remains the authority for validation. */
  error?: string | null | undefined;
  required?: boolean;
  className?: string;
}

/** Label + control + hint + error, wired together for screen readers. */
export function FormField({ label, children, hint, error, required = false, className }: FormFieldProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ') || undefined;

  const control = isValidElement(children)
    ? cloneElement(children, {
        id,
        ...(describedBy !== undefined && { 'aria-describedby': describedBy }),
        ...(error ? { 'aria-invalid': true } : {}),
        ...(required && { required: true }),
      })
    : children;

  return (
    <div className={className}>
      <label htmlFor={id} className="block text-[0.8125rem] font-medium">
        {label}
        {required ? (
          <span className="ml-0.5 text-danger" aria-hidden="true">
            *
          </span>
        ) : null}
      </label>
      <div className="mt-1.5">{control}</div>
      {hint ? (
        <p id={hintId} className="mt-1 text-xs text-ink-muted">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} className="mt-1 text-xs font-medium text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}
