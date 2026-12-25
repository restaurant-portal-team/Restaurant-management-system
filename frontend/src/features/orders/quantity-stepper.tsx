import { cn } from '../../lib/cn';

interface QuantityStepperProps {
  name: string;
  quantity: number;
  onIncrement: () => void;
  onDecrement: () => void;
  /** Why "+" is disabled (D3 limits), also used as its tooltip. */
  incrementBlocked?: string | null;
  disabled?: boolean;
  className?: string;
}

const stepButton =
  'grid size-11 place-items-center rounded-lg text-lg font-semibold transition-[background-color,transform] duration-150 ' +
  'hover:bg-surface-sunken active:scale-95 disabled:cursor-not-allowed disabled:text-ink-muted disabled:opacity-50 ' +
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500';

/** "− n +" control with 44px touch targets; the count is announced through the buttons' labels. */
export function QuantityStepper({
  name,
  quantity,
  onIncrement,
  onDecrement,
  incrementBlocked = null,
  disabled = false,
  className,
}: QuantityStepperProps) {
  return (
    <div
      role="group"
      aria-label={`Quantity of ${name}`}
      className={cn('inline-flex items-center rounded-xl border border-line bg-surface-raised shadow-xs', className)}
    >
      <button
        type="button"
        className={stepButton}
        aria-label={quantity === 1 ? `Remove ${name}` : `One less ${name}`}
        onClick={onDecrement}
        disabled={disabled}
      >
        <span aria-hidden="true">−</span>
      </button>
      <span className="min-w-8 text-center font-semibold tabular-nums" aria-live="polite">
        {quantity}
      </span>
      <button
        type="button"
        className={stepButton}
        aria-label={`One more ${name}`}
        title={incrementBlocked ?? undefined}
        onClick={onIncrement}
        disabled={disabled || incrementBlocked !== null}
      >
        <span aria-hidden="true">+</span>
      </button>
    </div>
  );
}
