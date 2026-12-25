import { useId, useRef, useState } from 'react';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { Spinner } from '../../components/ui/spinner';
import { ApiError } from '../../lib/api-client';
import { cn } from '../../lib/cn';
import { orderErrorMessage } from '../kitchen/kitchen-shared';
import { CANCEL_REASON_MAX, cancelReasonError, normalizeReason } from './cancel-reason';
import { useCancelOrder } from './use-order-views';

interface Problem {
  /** unknown: the request may have been applied. failed: the server says it was not. */
  kind: 'unknown' | 'failed';
  text: string;
}

/**
 * F21 owner cancellation of a PENDING order, inside the order-detail dialog. Two steps: "Cancel order" opens the form,
 * "Confirm cancellation" sends it once. A conflict (the kitchen accepted it meanwhile) or a lost connection is shown
 * here, and the order is re-read from the server, which hides the form when the order is no longer PENDING.
 */
export function CancelOrderPanel({
  orderId,
  orderNumber,
  pending,
  onBusyChange,
}: {
  orderId: string;
  orderNumber: number;
  pending: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const mutation = useCancelOrder();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // Set in the click itself (the mutation's own state arrives a tick later), so a double click cannot send twice.
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const error = cancelReasonError(reason);
  const count = Array.from(normalizeReason(reason)).length;

  const setBusyBoth = (value: boolean) => {
    setBusy(value);
    onBusyChange(value);
  };

  const submit = () => {
    if (busy) return;
    setTouched(true);
    if (error !== null) {
      field.current?.focus();
      return;
    }
    setProblem(null);
    setBusyBoth(true);
    mutation.mutate(
      { id: orderId, reason: normalizeReason(reason) },
      {
        onSuccess: () => {
          setDone(`Order #${String(orderNumber)} was cancelled.`);
          setOpen(false);
        },
        onError: (failure: unknown) => {
          const unknown = !(failure instanceof ApiError) || failure.status === null || failure.status >= 500;
          setProblem({
            kind: unknown ? 'unknown' : 'failed',
            text: unknown
              ? 'We could not confirm the cancellation. The order has been reloaded: check its status before trying again.'
              : orderErrorMessage(failure, 'The order was not cancelled.', 'Your account can no longer cancel orders.'),
          });
        },
        onSettled: () => {
          setBusyBoth(false);
        },
      },
    );
  };

  const messages = (
    <>
      {done !== null && (
        <p role="status" className="rounded-lg border border-line bg-surface-sunken px-3 py-2.5 text-[0.8125rem]">
          {done}
        </p>
      )}
      {problem !== null && (
        <p
          role="alert"
          className={cn(
            'rounded-lg border px-3 py-2.5 text-[0.8125rem]',
            problem.kind === 'unknown' ? 'border-warning/40 bg-warning/8' : 'border-danger/30 bg-danger/8',
          )}
        >
          {problem.text}
        </p>
      )}
    </>
  );

  if (!pending) return done === null && problem === null ? null : <div className="space-y-3">{messages}</div>;

  if (!open) {
    return (
      <div className="space-y-3">
        {messages}
        <Button
          variant="secondary"
          className="border-danger/40 text-danger hover:bg-danger/8"
          onClick={() => {
            setOpen(true);
            setProblem(null);
            requestAnimationFrame(() => field.current?.focus());
          }}
        >
          <Icon name="ban" className="size-4" />
          Cancel order
        </Button>
      </div>
    );
  }

  const showError = touched && error !== null;
  return (
    <section aria-labelledby={`${id}-title`} className="space-y-3 rounded-lg border border-danger/30 bg-danger/4 p-3.5">
      <h3 id={`${id}-title`} className="text-[0.9375rem] font-semibold">
        Cancel order #{orderNumber}?
      </h3>
      <p className="flex items-start gap-2 text-[0.8125rem] text-ink-muted">
        <Icon name="alert" className="mt-0.5 size-4 shrink-0" />
        Only orders the kitchen has not accepted can be cancelled. The order and its history are kept; this cannot be
        undone.
      </p>
      <div>
        <label htmlFor={`${id}-reason`} className="block text-[0.8125rem] font-medium">
          Reason
        </label>
        <textarea
          ref={field}
          id={`${id}-reason`}
          rows={2}
          required
          maxLength={CANCEL_REASON_MAX * 2}
          value={reason}
          aria-invalid={showError ? true : undefined}
          aria-describedby={`${id}-hint`}
          readOnly={busy}
          onChange={(e) => {
            setReason(e.target.value);
          }}
          onBlur={() => {
            setTouched(true);
          }}
          className={cn(
            'mt-1.5 block w-full resize-y rounded-lg border border-line bg-surface-raised px-3 py-2 text-sm text-ink shadow-xs',
            'transition-[border-color,box-shadow] duration-150 placeholder:text-ink-muted/80 hover:border-line-strong',
            'focus:border-brand-500 focus:ring-3 focus:ring-brand-500/15 focus:outline-none aria-invalid:border-danger',
          )}
          placeholder="For example: the guest left before ordering was confirmed"
        />
        <p id={`${id}-hint`} className={cn('mt-1.5 text-xs', showError ? 'text-danger' : 'text-ink-muted')}>
          {showError ? error : `${String(count)} / ${String(CANCEL_REASON_MAX)} characters. Visible to owners only.`}
        </p>
      </div>
      {messages}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button
          variant="secondary"
          aria-disabled={busy}
          onClick={() => {
            if (busy) return;
            setOpen(false);
            setTouched(false);
            setProblem(null);
          }}
        >
          Keep order
        </Button>
        <Button
          // aria-disabled (not disabled) while busy: a disabled button drops keyboard focus.
          aria-disabled={busy}
          className={cn(
            'bg-danger text-white hover:bg-danger/90 active:bg-danger dark:text-surface',
            busy && 'cursor-wait opacity-80',
          )}
          onClick={submit}
        >
          {busy ? <Spinner className="size-4" label="Cancelling" /> : null}
          {busy ? 'Cancelling…' : problem === null ? 'Confirm cancellation' : 'Try again'}
        </Button>
      </div>
    </section>
  );
}
