import { type SubmitEvent, useId, useRef, useState } from 'react';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { FormField, Select, TextInput } from '../components/ui/form-field';
import { Icon } from '../components/ui/icon';
import { PageHeader } from '../components/ui/page-header';
import { Spinner } from '../components/ui/spinner';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/states';
import { StatusBadge, type StatusTone } from '../components/ui/status-badge';
import { STATUS_LABEL, type StockStatus } from '../features/ingredients/ingredients-api';
import {
  BASE_SYMBOL,
  formatQuantity,
  INPUT_UNITS,
  type InputUnit,
  toBaseQuantity,
} from '../features/ingredients/quantity-input';
import { useIngredientsList } from '../features/ingredients/use-ingredients';
import { classify, newIdempotencyKey, type Outcome, type PendingSubmission } from '../features/inventory/idempotency';
import {
  type AdjustmentPayload,
  type AdjustmentType,
  type StockSummary,
  submitAdjustment,
  TYPE_LABEL,
} from '../features/inventory/inventory-api';
import { fromThousandths, MAX_STOCK, statusOf, toThousandths } from '../features/inventory/stock-math';
import { useIngredientStock, useRefreshStock } from '../features/inventory/use-inventory';
import { cn } from '../lib/cn';

const STATUS_TONE: Record<StockStatus, StatusTone> = {
  HEALTHY: 'success',
  LOW_STOCK: 'warning',
  OUT_OF_STOCK: 'danger',
};
const TABS: { type: AdjustmentType; label: string; hint: string }[] = [
  { type: 'STOCK_IN', label: 'Stock in', hint: 'Add a delivery or purchase.' },
  { type: 'WASTE', label: 'Waste', hint: 'Remove spoiled, spilled or damaged stock.' },
  { type: 'ADJUSTMENT', label: 'Count correction', hint: 'Enter the amount you actually counted.' },
];

const amount = (value: string, unit: StockSummary['unit']) => `${formatQuantity(value)} ${BASE_SYMBOL[unit]}`;

interface Preview {
  ok: boolean;
  message: string;
  payload?: AdjustmentPayload;
  next?: string;
  status?: StockStatus;
}

function preview(
  type: AdjustmentType,
  value: string,
  inputUnit: InputUnit,
  reason: string,
  stock: StockSummary,
): Preview {
  if (value.trim() === '') return { ok: false, message: '' };
  const converted = toBaseQuantity(value, inputUnit, stock.unit);
  if (!converted.ok) return { ok: false, message: converted.error };
  const entered = toThousandths(converted.value);
  const current = toThousandths(stock.stockQuantity);
  let next: bigint;
  if (type === 'STOCK_IN') {
    if (entered === 0n) return { ok: false, message: 'Enter an amount greater than zero.' };
    next = current + entered;
  } else if (type === 'WASTE') {
    if (entered === 0n) return { ok: false, message: 'Enter an amount greater than zero.' };
    if (entered > current) return { ok: false, message: `Only ${amount(stock.stockQuantity, stock.unit)} in stock.` };
    next = current - entered;
  } else {
    if (entered === current) return { ok: false, message: 'The counted amount equals the current stock.' };
    next = entered;
  }
  if (next > MAX_STOCK) return { ok: false, message: 'The new stock would exceed 10,000,000.' };
  const cleanReason = reason.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (type !== 'STOCK_IN' && cleanReason === '') return { ok: false, message: 'Enter a reason.' };
  const status = statusOf(next, toThousandths(stock.minimumStock));
  return {
    ok: true,
    message: '',
    next: fromThousandths(next),
    status,
    payload: {
      ingredientId: stock.id,
      type,
      ...(type === 'ADJUSTMENT' ? { countedStock: converted.value } : { quantity: converted.value }),
      expectedStock: stock.stockQuantity,
      expectedStockVersion: stock.stockVersion,
      ...(cleanReason ? { reason: cleanReason } : {}),
    },
  };
}

/** F08 Owner stock in / waste / count correction. The API enforces OWNER-only access and recomputes everything. */
export function StockAdjustmentsPage() {
  const ingredients = useIngredientsList();
  const [ingredientId, setIngredientId] = useState<string | null>(null);
  const [type, setType] = useState<AdjustmentType>('STOCK_IN');
  const [value, setValue] = useState('');
  const [inputUnit, setInputUnit] = useState<InputUnit>('g');
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState<PendingSubmission | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const stock = useIngredientStock(ingredientId);
  const refresh = useRefreshStock();
  const selectId = useId();
  const amountId = useId();
  const unitId = useId();
  const reasonId = useId();

  const active = (ingredients.data ?? []).filter((i) => !i.isArchived);
  const summary = stock.data?.ingredient ?? null;
  const unknown = outcome?.kind === 'unknown' && pending !== null;
  const locked = busy || unknown;
  const view = summary ? preview(type, value, inputUnit, reason, summary) : null;

  function resetForm() {
    setValue('');
    setReason('');
  }

  async function send(submission: PendingSubmission) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const result = await submitAdjustment(submission.payload, submission.key);
      setPending(null);
      setOutcome({ kind: 'success' });
      resetForm();
      const m = result.movement;
      setNotice(
        `${result.replayed ? 'Already saved earlier: ' : 'Saved: '}${TYPE_LABEL[m.type]} ${formatQuantity(m.quantityDelta.replace('-', ''))} ${BASE_SYMBOL[m.unit]}. Stock after this entry: ${amount(m.balanceAfter, m.unit)}.`,
      );
    } catch (error: unknown) {
      const result = classify(error);
      setOutcome(result);
      // Confirmed rejections end this submission; an unknown outcome keeps the key and payload for a safe retry.
      if (result.kind === 'rejected') setPending(null);
    } finally {
      inFlight.current = false;
      setBusy(false);
      await refresh();
    }
  }

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || !view?.ok || !view.payload) return;
    const submission = { key: newIdempotencyKey(), payload: view.payload };
    setPending(submission);
    setOutcome(null);
    void send(submission);
  }

  function choose(id: string) {
    setIngredientId(id || null);
    setOutcome(null);
    setNotice(null);
    resetForm();
    const unit = active.find((i) => i.id === id)?.unit ?? 'G';
    setInputUnit(INPUT_UNITS[unit][0] ?? 'g');
  }

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Inventory"
        title="Stock In & Adjustments"
        description="Record deliveries, waste and count corrections. Every change is saved as a permanent stock movement."
      />

      <p role="status" aria-live="polite" className={cn('text-sm', notice ? 'animate-fade-up' : 'sr-only')}>
        {notice}
      </p>

      {ingredients.isPending ? (
        <Skeleton className="h-64" />
      ) : ingredients.isError ? (
        <ErrorState
          title="Ingredients could not be loaded"
          message="Please try again."
          onRetry={() => void ingredients.refetch()}
        />
      ) : active.length === 0 ? (
        <EmptyState
          icon="inventory"
          title="No active ingredients"
          description="Add an ingredient first, then record its stock here."
        />
      ) : (
        <Card className="max-w-3xl space-y-5">
          <div>
            <label htmlFor={selectId} className="block text-[0.8125rem] font-medium">
              Ingredient
            </label>
            <Select
              id={selectId}
              className="mt-1.5"
              value={ingredientId ?? ''}
              disabled={locked}
              onChange={(e) => {
                choose(e.target.value);
              }}
            >
              <option value="">Choose an ingredient…</option>
              {active.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
            </Select>
          </div>

          {ingredientId === null ? null : stock.isPending ? (
            <Skeleton className="h-24" />
          ) : stock.isError || !summary ? (
            <ErrorState
              title="Stock could not be loaded"
              message="Please try again."
              onRetry={() => void stock.refetch()}
            />
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-line bg-surface-sunken/70 px-3.5 py-2.5">
                <span className="text-[0.8125rem] text-ink-muted">Current stock</span>
                <span className="text-lg font-semibold tracking-[-0.01em] tabular-nums">
                  {amount(summary.stockQuantity, summary.unit)}
                </span>
                <StatusBadge tone={STATUS_TONE[summary.stockStatus]}>{STATUS_LABEL[summary.stockStatus]}</StatusBadge>
                <span className="text-xs text-ink-muted">Minimum {amount(summary.minimumStock, summary.unit)}</span>
              </div>

              <div
                role="tablist"
                aria-label="Type of change"
                className="inline-flex max-w-full flex-wrap gap-1 rounded-lg border border-line bg-surface-sunken p-1"
              >
                {TABS.map((tab) => (
                  <button
                    key={tab.type}
                    type="button"
                    role="tab"
                    aria-selected={type === tab.type}
                    disabled={locked}
                    onClick={() => {
                      setType(tab.type);
                      setOutcome(null);
                      resetForm();
                    }}
                    className={cn(
                      'inline-flex h-8 items-center rounded-md px-3 text-[0.8125rem] font-medium transition-[background-color,color,box-shadow] duration-150',
                      'disabled:cursor-not-allowed disabled:opacity-60',
                      type === tab.type
                        ? 'bg-surface-raised text-ink shadow-(--shadow-card) ring-1 ring-line'
                        : 'text-ink-muted hover:text-ink',
                    )}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <form noValidate onSubmit={handleSubmit} className="space-y-4" aria-busy={busy}>
                <p className="text-[0.8125rem] text-ink-muted">{TABS.find((t) => t.type === type)?.hint}</p>
                <div>
                  <label htmlFor={amountId} className="block text-[0.8125rem] font-medium">
                    {type === 'ADJUSTMENT' ? 'Counted stock' : 'Amount'}
                  </label>
                  <div className="mt-1.5 flex gap-2">
                    <TextInput
                      id={amountId}
                      inputMode="decimal"
                      autoComplete="off"
                      maxLength={24}
                      value={value}
                      disabled={locked}
                      aria-describedby={`${amountId}-preview`}
                      onChange={(e) => {
                        setValue(e.target.value);
                      }}
                    />
                    <label htmlFor={unitId} className="sr-only">
                      Amount unit
                    </label>
                    <select
                      id={unitId}
                      value={inputUnit}
                      disabled={locked || INPUT_UNITS[summary.unit].length === 1}
                      onChange={(e) => {
                        setInputUnit(e.target.value as InputUnit);
                      }}
                      className="h-9 w-24 shrink-0 rounded-lg border border-line bg-surface-raised px-2.5 text-sm shadow-xs transition-[border-color,box-shadow] hover:border-line-strong focus:border-brand-500 focus:ring-3 focus:ring-brand-500/15 focus:outline-none disabled:cursor-not-allowed disabled:bg-surface-sunken disabled:opacity-70"
                    >
                      {INPUT_UNITS[summary.unit].map((u) => (
                        <option key={u} value={u}>
                          {u}
                        </option>
                      ))}
                    </select>
                  </div>
                  <p id={`${amountId}-preview`} className="mt-1.5 text-xs" aria-live="polite">
                    {view?.ok && view.next && view.status ? (
                      <span className="text-ink">
                        New stock: <span className="font-semibold tabular-nums">{amount(view.next, summary.unit)}</span>{' '}
                        · {STATUS_LABEL[view.status]}
                      </span>
                    ) : (
                      <span className="text-danger">{view?.message}</span>
                    )}
                  </p>
                </div>
                <FormField label={type === 'STOCK_IN' ? 'Note (optional)' : 'Reason'} required={type !== 'STOCK_IN'}>
                  <TextInput
                    id={reasonId}
                    autoComplete="off"
                    maxLength={300}
                    value={reason}
                    disabled={locked}
                    onChange={(e) => {
                      setReason(e.target.value);
                    }}
                  />
                </FormField>

                {outcome?.kind === 'rejected' ? (
                  <p
                    role="alert"
                    className="rounded-lg border border-danger/30 bg-danger/8 px-3 py-2.5 text-[0.8125rem] text-danger"
                  >
                    {outcome.status === 409
                      ? `${outcome.message} The current stock has been reloaded above - review it before entering a new change.`
                      : outcome.message}
                  </p>
                ) : null}

                {unknown ? (
                  <div
                    role="alert"
                    className="space-y-2.5 rounded-lg border border-warning/40 bg-warning/12 px-3 py-2.5 text-[0.8125rem] text-warning"
                  >
                    <p className="flex gap-2">
                      <Icon name="alert" className="mt-0.5 size-4" />
                      {outcome.message}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => {
                          void send(pending);
                        }}
                      >
                        {busy ? <Spinner label="Retrying" /> : <Icon name="refresh" className="size-4" />}
                        Retry safely
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onClick={() => {
                          setPending(null);
                          setOutcome(null);
                        }}
                      >
                        I checked the history - start a new entry
                      </Button>
                    </div>
                  </div>
                ) : null}

                <div className="flex justify-end">
                  <Button type="submit" disabled={locked || !view?.ok}>
                    {busy ? <Spinner label="Saving" /> : null}
                    {busy ? 'Saving…' : `Save ${TABS.find((t) => t.type === type)?.label.toLowerCase() ?? ''}`}
                  </Button>
                </div>
              </form>

              {stock.data.movements.length > 0 ? (
                <div>
                  <h2 className="text-sm font-semibold">Latest movements</h2>
                  <ul aria-label="Latest movements" className="mt-2 divide-y divide-line text-sm">
                    {stock.data.movements.map((m) => (
                      <li key={m.id} className="flex flex-wrap justify-between gap-2 py-2">
                        <span>
                          {TYPE_LABEL[m.type]} ·{' '}
                          <span className="tabular-nums">
                            {m.quantityDelta.startsWith('-') ? '' : '+'}
                            {formatQuantity(m.quantityDelta)} {BASE_SYMBOL[m.unit]}
                          </span>
                        </span>
                        <span className="text-ink-muted">
                          {m.actor.fullName} · {new Date(m.createdAt).toLocaleString()}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </>
          )}
        </Card>
      )}
    </div>
  );
}
