import { Button } from '../../components/ui/button';
import { Dialog } from '../../components/ui/dialog';
import { Icon } from '../../components/ui/icon';
import { Spinner } from '../../components/ui/spinner';
import { cn } from '../../lib/cn';
import { kitchenTableName } from '../kitchen/kitchen-api';
import type { WaiterOrder } from './waiter-api';

export interface ServeProblem {
  /** unknown: the request may have been applied. failed: the server says it was not. */
  kind: 'unknown' | 'failed';
  text: string;
}

interface ConfirmServedDialogProps {
  order: WaiterOrder | null;
  busy: boolean;
  problem: ServeProblem | null;
  onCancel: () => void;
  onConfirm: () => void;
}

/** F14 (revised D5): serving cannot be undone, so the waiter confirms the order and table first. */
export function ConfirmServedDialog({ order, busy, problem, onCancel, onConfirm }: ConfirmServedDialogProps) {
  // The request cannot be recalled once sent, so the dialog stays open until its outcome is known.
  const cancel = () => {
    if (!busy) onCancel();
  };
  const table = order === null ? '' : kitchenTableName(order.table);
  return (
    <Dialog
      open={order !== null}
      onClose={cancel}
      title={order === null ? '' : `Serve order #${String(order.orderNumber)}?`}
      description={`Confirm that all the food for this order has been delivered to ${table}.`}
      footer={
        <>
          <Button variant="secondary" className="min-h-12 flex-1 sm:flex-none" aria-disabled={busy} onClick={cancel}>
            {problem?.kind === 'unknown' ? 'Close' : 'Cancel'}
          </Button>
          <Button
            // aria-disabled (not disabled) while busy: a disabled button drops keyboard focus.
            aria-disabled={busy}
            className={cn('min-h-12 flex-1 sm:flex-none', busy && 'cursor-wait opacity-80')}
            onClick={() => {
              if (!busy) onConfirm();
            }}
          >
            {busy ? <Spinner className="size-4" label="Saving" /> : <Icon name="checkCircle" className="size-4" />}
            {busy ? 'Saving…' : problem === null ? 'Confirm Served' : 'Try again'}
          </Button>
        </>
      }
    >
      <dl className="grid grid-cols-2 gap-3">
        <div className="rounded-lg border border-line bg-surface-sunken/70 px-3.5 py-2.5">
          <dt className="text-xs text-ink-muted">Order</dt>
          <dd className="text-lg font-semibold tabular-nums">#{order?.orderNumber}</dd>
        </div>
        <div className="rounded-lg border border-line bg-surface-sunken/70 px-3.5 py-2.5">
          <dt className="text-xs text-ink-muted">Table</dt>
          <dd className="text-lg font-semibold break-words">{table}</dd>
        </div>
      </dl>
      <p className="mt-3 flex items-start gap-2 text-[0.8125rem] text-ink-muted">
        <Icon name="alert" className="mt-0.5 size-4 shrink-0" />
        This action cannot be undone.
      </p>
      {problem !== null && (
        <p
          role="alert"
          className={cn(
            'mt-3 rounded-lg border px-3 py-2.5 text-[0.8125rem]',
            problem.kind === 'unknown' ? 'border-warning/40 bg-warning/8' : 'border-danger/30 bg-danger/8',
          )}
        >
          {problem.text}
        </p>
      )}
    </Dialog>
  );
}
