import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Button } from '../../components/ui/button';
import { Dialog } from '../../components/ui/dialog';
import { FormField, TextInput } from '../../components/ui/form-field';
import { Icon } from '../../components/ui/icon';
import { Spinner } from '../../components/ui/spinner';
import { ErrorState, Skeleton } from '../../components/ui/states';
import { ApiError } from '../../lib/api-client';
import { orderErrorMessage } from '../kitchen/kitchen-shared';
import { formatPrice } from '../menu/money';
import { tableName } from '../orders/order-api';
import { isUnknownOutcome } from '../waiter/waiter-api';
import { type Bill, type BillingOrder, parseDiscount } from './billing-api';
import { dateTime } from './format';
import { Receipt } from './receipt';
import { useBill, useRecordPayment } from './use-billing';

const billingError = (error: unknown, fallback: string) =>
  orderErrorMessage(error, fallback, 'Your account can no longer use billing.');

/** The clicked button is replaced by the next step, so keyboard and screen reader focus moves to that step. */
function FocusOnMount({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <div ref={ref} tabIndex={-1} className={className}>
      {children}
    </div>
  );
}

function Amount({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) {
  return (
    <div
      className={
        strong
          ? 'flex justify-between gap-4 border-t border-dashed border-line-strong pt-2 text-[0.9375rem] font-semibold'
          : 'flex justify-between gap-4 text-[0.8125rem] text-ink-muted [&>dd]:text-ink'
      }
    >
      <dt>{label}</dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  );
}

function BillItems({ bill }: { bill: Bill }) {
  return (
    <ul aria-label="Dishes" className="divide-y divide-line">
      {bill.items.map((item, index) => (
        <li key={`${item.name}-${String(index)}`} className="flex items-start justify-between gap-4 py-2 text-[0.8125rem]">
          <span className="min-w-0 break-words">
            <span className="font-medium">
              {item.quantity} × {item.name}
            </span>
            <span className="block text-xs text-ink-muted">{formatPrice(item.unitPrice)} each</span>
          </span>
          <span className="shrink-0 tabular-nums">{formatPrice(item.lineTotal)}</span>
        </li>
      ))}
    </ul>
  );
}

interface BillDialogProps {
  order: BillingOrder | null;
  onClose: () => void;
}

/**
 * F16 bill: review -> confirm the cash amount -> receipt. The confirm step names the exact amount because a payment
 * cannot be undone. The server calculates the total and records at most one payment per order.
 */
export function BillDialog({ order, onClose }: BillDialogProps) {
  const query = useBill(order?.id ?? null);
  const pay = useRecordPayment();
  const [discount, setDiscount] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<{ discount?: string; reason?: string }>({});
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [justPaid, setJustPaid] = useState(false);
  const sending = useRef(false);

  const bill = query.data;
  const payment = bill?.payment ?? null;
  const amounts = bill === undefined ? null : parseDiscount(discount, bill.subtotal);
  const total = amounts?.ok === true ? amounts.total : null;
  const hasDiscount = amounts?.ok === true && amounts.discount !== '0.00';

  function close() {
    // The payment request keeps running; closing now would hide whether it worked.
    if (sending.current) return;
    setDiscount('');
    setReason('');
    setErrors({});
    setConfirming(false);
    setProblem(null);
    setJustPaid(false);
    onClose();
  }

  function review() {
    if (amounts === null) return;
    const next = {
      ...(amounts.ok ? {} : { discount: amounts.error }),
      ...(hasDiscount && reason.trim() === '' ? { reason: 'Enter a reason for the discount.' } : {}),
      ...(amounts.ok && !hasDiscount && reason.trim() !== ''
        ? { reason: 'Enter a discount, or clear the reason.' }
        : {}),
    };
    setErrors(next);
    setProblem(null);
    if (Object.keys(next).length === 0) setConfirming(true);
  }

  function confirm() {
    if (sending.current || bill === undefined || amounts?.ok !== true) return;
    sending.current = true;
    setProblem(null);
    pay.mutate(
      { id: bill.id, input: hasDiscount ? { discount: amounts.discount, discountReason: reason.trim() } : {} },
      {
        onSuccess: () => {
          setConfirming(false);
          setJustPaid(true);
        },
        onError: (error) => {
          if (isUnknownOutcome(error)) {
            setProblem(
              'We could not confirm the payment, because the server did not answer. You can safely try again: an order is never paid twice.',
            );
            return;
          }
          setProblem(billingError(error, 'The payment was not recorded. Please try again.'));
          // 503 / 429: the same request may work in a moment. Otherwise go back to the refreshed bill.
          if (!(error instanceof ApiError && (error.status === 503 || error.status === 429))) setConfirming(false);
        },
        onSettled: () => {
          sending.current = false;
        },
      },
    );
  }

  const problemText =
    problem === null ? null : (
      <p role="alert" className="rounded-lg border border-danger/40 bg-danger/8 px-3 py-2.5 text-[0.8125rem]">
        {problem}
      </p>
    );

  let body: ReactNode;
  let footer: ReactNode = (
    <Button key="close" variant="secondary" onClick={close}>
      Close
    </Button>
  );

  if (bill === undefined) {
    body = query.isError ? (
      <ErrorState
        title="Bill could not be loaded"
        message={billingError(query.error, 'Please try again.')}
        onRetry={() => void query.refetch()}
      />
    ) : (
      <div aria-busy="true">
        <span className="sr-only" role="status">
          Loading bill
        </span>
        <Skeleton className="h-40" />
      </div>
    );
  } else if (payment !== null) {
    body = (
      <div className="space-y-4">
        {problemText}
        {justPaid ? (
          <FocusOnMount className="flex items-center gap-2 rounded-lg border border-success/40 bg-success/8 px-3 py-2.5 text-[0.8125rem] font-medium">
            <Icon name="check" className="size-4 shrink-0 text-success" />
            <span role="status">Payment of {formatPrice(payment.total)} recorded.</span>
          </FocusOnMount>
        ) : null}
        <BillItems bill={bill} />
        <dl className="space-y-1.5 rounded-lg bg-surface-sunken/70 px-3 py-2.5">
          <Amount label="Subtotal" value={formatPrice(bill.subtotal)} />
          {payment.discount === '0.00' ? null : <Amount label="Discount" value={`-${formatPrice(payment.discount)}`} />}
          <Amount strong label="Paid in cash" value={formatPrice(payment.total)} />
        </dl>
        {payment.discountReason === null ? null : (
          <p className="text-[0.8125rem] break-words text-ink-muted">Discount reason: {payment.discountReason}</p>
        )}
        <p className="text-xs text-ink-muted">
          Recorded by {payment.recordedBy} ·{' '}
          <time dateTime={payment.paidAt}>{dateTime.format(new Date(payment.paidAt))}</time>
        </p>
        <Receipt bill={bill} payment={payment} />
      </div>
    );
    footer = (
      <>
        {footer}
        <Button
          key="print"
          onClick={() => {
            window.print();
          }}
        >
          <Icon name="printer" className="size-4" />
          Print receipt
        </Button>
      </>
    );
  } else if (!bill.payable) {
    body = <p className="text-sm">This order cannot be paid now. Only served orders can be paid.</p>;
  } else if (confirming && total !== null) {
    body = (
      <FocusOnMount className="space-y-3">
        <div className="rounded-lg border border-line bg-surface-sunken/70 px-4 py-3 text-center">
          <p className="text-xs font-medium tracking-wide text-ink-muted uppercase">Cash to collect</p>
          <p className="mt-0.5 text-3xl font-semibold tracking-[-0.02em] tabular-nums">{formatPrice(total)}</p>
        </div>
        <p className="text-[0.8125rem]">
          Confirm only after you have received the cash. A recorded payment cannot be changed or undone here.
        </p>
        {problemText}
      </FocusOnMount>
    );
    footer = (
      <>
        <Button
          key="back"
          variant="secondary"
          disabled={pay.isPending}
          onClick={() => {
            setConfirming(false);
            setProblem(null);
          }}
        >
          Back
        </Button>
        {/* aria-disabled (not disabled) while sending: a disabled button drops keyboard focus. */}
        <Button key="confirm" aria-disabled={pay.isPending} onClick={confirm}>
          {pay.isPending ? <Spinner label="Recording payment" /> : null}
          Confirm cash payment
        </Button>
      </>
    );
  } else {
    body = (
      <div className="space-y-4">
        {problemText}
        <BillItems bill={bill} />
        <form
          id="bill-form"
          noValidate
          className="space-y-3 border-t border-line pt-3"
          onSubmit={(event) => {
            event.preventDefault();
            review();
          }}
        >
          <FormField label="Discount in rupees (optional)" error={errors.discount}>
            <TextInput
              inputMode="decimal"
              autoComplete="off"
              maxLength={14}
              value={discount}
              placeholder="0"
              onChange={(event) => {
                setDiscount(event.target.value);
              }}
            />
          </FormField>
          {discount.trim() === '' && reason === '' ? null : (
            <FormField label="Reason for the discount" error={errors.reason}>
              <TextInput
                autoComplete="off"
                maxLength={300}
                value={reason}
                onChange={(event) => {
                  setReason(event.target.value);
                }}
              />
            </FormField>
          )}
        </form>
        <dl className="space-y-1.5 rounded-lg bg-surface-sunken/70 px-3 py-2.5" aria-live="polite">
          <Amount label="Subtotal" value={formatPrice(bill.subtotal)} />
          {amounts?.ok === true && hasDiscount ? (
            <Amount label="Discount" value={`-${formatPrice(amounts.discount)}`} />
          ) : null}
          <Amount strong label="Total" value={total === null ? '-' : formatPrice(total)} />
        </dl>
      </div>
    );
    footer = (
      <>
        {footer}
        <Button key="review" type="submit" form="bill-form">
          <Icon name="wallet" className="size-4" />
          Take cash payment
        </Button>
      </>
    );
  }

  return (
    <Dialog
      open={order !== null}
      onClose={close}
      title={order === null ? '' : `Bill for order #${String(order.orderNumber)}`}
      description={order === null ? '' : tableName(order.table)}
      footer={footer}
    >
      <div className="max-h-[60dvh] overflow-y-auto p-1">{body}</div>
    </Dialog>
  );
}
