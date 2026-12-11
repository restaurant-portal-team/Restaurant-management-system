import { type SubmitEvent, useId, useState } from 'react';
import { Button } from '../components/ui/button';
import { type Column, DataTable } from '../components/ui/data-table';
import { Dialog } from '../components/ui/dialog';
import { FormField, Select, TextInput } from '../components/ui/form-field';
import { Icon } from '../components/ui/icon';
import { PageHeader } from '../components/ui/page-header';
import { Spinner } from '../components/ui/spinner';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/states';
import { StatusBadge, type StatusTone } from '../components/ui/status-badge';
import {
  type Ingredient,
  type IngredientChanges,
  normalizeNameInput,
  STATUS_LABEL,
  type StockStatus,
} from '../features/ingredients/ingredients-api';
import {
  BASE_SYMBOL,
  editableQuantity,
  formatQuantity,
  type IngredientUnit,
  INPUT_UNITS,
  type InputUnit,
  toBaseQuantity,
  UNIT_LABEL,
} from '../features/ingredients/quantity-input';
import { useCreateIngredient, useIngredientsList, useUpdateIngredient } from '../features/ingredients/use-ingredients';
import { ApiError } from '../lib/api-client';
import { cn } from '../lib/cn';

const STATUS_TONE: Record<StockStatus, StatusTone> = {
  HEALTHY: 'success',
  LOW_STOCK: 'warning',
  OUT_OF_STOCK: 'danger',
};
const FILTERS = ['ALL', 'ACTIVE', 'LOW_STOCK', 'OUT_OF_STOCK', 'ARCHIVED'] as const;
type Filter = (typeof FILTERS)[number];
const FILTER_LABEL: Record<Filter, string> = {
  ALL: 'All',
  ACTIVE: 'Active',
  LOW_STOCK: 'Low stock',
  OUT_OF_STOCK: 'Out of stock',
  ARCHIVED: 'Archived',
};
const matches = (i: Ingredient, f: Filter): boolean =>
  f === 'ALL' ||
  (f === 'ACTIVE' && !i.isArchived) ||
  (f === 'ARCHIVED' && i.isArchived) ||
  (!i.isArchived && i.stockStatus === f);
const NAME_MAX = 100;

function errorMessage(error: unknown, fallback = 'The change could not be saved. Please try again.'): string {
  if (error instanceof ApiError) {
    if (error.status === null) return error.message;
    if (error.status === 401) return 'Your session has ended. Please sign in again.';
    if (error.status === 429) return 'Too many requests. Please wait a moment and try again.';
    if (error.message !== 'The request failed.') return error.message;
  }
  return fallback;
}

const amount = (value: string, unit: IngredientUnit) => `${formatQuantity(value)} ${BASE_SYMBOL[unit]}`;

type DialogState =
  | { kind: 'create' }
  | { kind: 'edit'; ingredient: Ingredient }
  | { kind: 'archive'; ingredient: Ingredient; archive: boolean }
  | null;

/** F07 Owner ingredient catalog. Data comes from /api/v1/ingredients; the API enforces OWNER-only access. */
export function IngredientsPage() {
  const list = useIngredientsList();
  const [filter, setFilter] = useState<Filter>('ALL');
  const [search, setSearch] = useState('');
  const [dialog, setDialog] = useState<DialogState>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const searchId = useId();

  const all = list.data ?? [];
  const query = normalizeNameInput(search).toLowerCase();
  const searched = query ? all.filter((i) => i.name.toLowerCase().includes(query)) : all;
  const counts = Object.fromEntries(FILTERS.map((f) => [f, searched.filter((i) => matches(i, f)).length])) as Record<
    Filter,
    number
  >;
  const rows = searched.filter((i) => matches(i, filter));
  const close = () => {
    setDialog(null);
  };

  const columns: Column<Ingredient>[] = [
    {
      key: 'name',
      header: 'Ingredient',
      cell: (i) => (
        <div className="min-w-40">
          <p className="font-medium">{i.name}</p>
          <p className="text-xs text-ink-muted">{UNIT_LABEL[i.unit]}</p>
        </div>
      ),
    },
    {
      key: 'stock',
      header: 'In stock',
      cell: (i) => <span className="tabular-nums">{amount(i.stockQuantity, i.unit)}</span>,
    },
    {
      key: 'minimum',
      header: 'Minimum',
      cell: (i) => <span className="tabular-nums">{amount(i.minimumStock, i.unit)}</span>,
    },
    {
      key: 'status',
      header: 'Status',
      cell: (i) =>
        i.isArchived ? (
          <StatusBadge tone="inactive">Archived</StatusBadge>
        ) : (
          <StatusBadge tone={STATUS_TONE[i.stockStatus]}>{STATUS_LABEL[i.stockStatus]}</StatusBadge>
        ),
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      cell: (i) => (
        <div className="flex justify-end gap-1">
          <Button
            variant="ghost"
            className="h-11"
            aria-label={`Edit ${i.name}`}
            onClick={() => {
              setNotice(null);
              setDialog({ kind: 'edit', ingredient: i });
            }}
          >
            <Icon name="edit" className="size-4" />
            <span className="hidden sm:inline">Edit</span>
          </Button>
          <Button
            variant="ghost"
            className={cn('h-11', !i.isArchived && 'text-danger hover:text-danger')}
            aria-label={`${i.isArchived ? 'Unarchive' : 'Archive'} ${i.name}`}
            onClick={() => {
              setNotice(null);
              setDialog({ kind: 'archive', ingredient: i, archive: !i.isArchived });
            }}
          >
            {i.isArchived ? 'Unarchive' : 'Archive'}
          </Button>
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Inventory"
        title="Ingredients"
        description="Keep track of every ingredient, its unit and the minimum stock you want on hand."
        actions={
          <Button
            onClick={() => {
              setNotice(null);
              setDialog({ kind: 'create' });
            }}
          >
            <Icon name="plus" className="size-4" />
            Add ingredient
          </Button>
        }
      />

      <p role="status" aria-live="polite" className={cn('text-sm', notice ? 'animate-fade-up' : 'sr-only')}>
        {notice}
      </p>

      {list.isPending ? (
        <div className="space-y-3" aria-busy="true">
          <span className="sr-only" role="status">
            Loading ingredients
          </span>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-16" />
          ))}
        </div>
      ) : list.isError ? (
        <ErrorState
          title="Ingredients could not be loaded"
          message={errorMessage(list.error, 'Please try again.')}
          onRetry={() => {
            void list.refetch();
          }}
        />
      ) : all.length === 0 ? (
        <EmptyState
          icon="inventory"
          title="No ingredients yet"
          description="Add the ingredients you cook with. Recipes and stock tracking build on this list."
        />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div role="group" aria-label="Filter ingredients" className="flex flex-wrap gap-2">
              {FILTERS.map((f) => (
                <button
                  key={f}
                  type="button"
                  aria-pressed={filter === f}
                  onClick={() => {
                    setFilter(f);
                  }}
                  className={cn(
                    'inline-flex min-h-11 items-center gap-2 rounded-full border px-4 text-sm font-medium transition-colors',
                    filter === f
                      ? 'border-brand-600 bg-brand-50 text-brand-800 dark:bg-brand-900/40 dark:text-brand-100'
                      : 'border-line text-ink-muted hover:bg-surface-sunken hover:text-ink',
                  )}
                >
                  {FILTER_LABEL[f]}
                  <span className="rounded-full bg-surface-sunken px-2 text-xs tabular-nums">{counts[f]}</span>
                </button>
              ))}
            </div>
            <div className="relative w-full lg:w-72">
              <label htmlFor={searchId} className="sr-only">
                Search ingredients
              </label>
              <Icon name="search" className="pointer-events-none absolute top-3 left-3.5 size-5 text-ink-muted" />
              <input
                id={searchId}
                type="search"
                value={search}
                placeholder="Search by name"
                autoComplete="off"
                onChange={(e) => {
                  setSearch(e.target.value);
                }}
                className="block h-11 w-full rounded-xl border border-line bg-surface pr-3.5 pl-11 text-sm transition-colors focus:border-brand-500"
              />
            </div>
          </div>

          <DataTable
            caption="Ingredients"
            columns={columns}
            rows={rows}
            getRowKey={(i) => i.id}
            empty={
              <EmptyState
                icon="search"
                title="No matching ingredients"
                description="Try another search or filter to see the rest of your ingredients."
              />
            }
          />
        </div>
      )}

      {dialog?.kind === 'create' || dialog?.kind === 'edit' ? (
        <IngredientFormDialog
          ingredient={dialog.kind === 'edit' ? dialog.ingredient : null}
          onClose={close}
          onSaved={(ingredient, created) => {
            setNotice(created ? `${ingredient.name} was added.` : `${ingredient.name} was updated.`);
            close();
          }}
        />
      ) : null}

      {dialog?.kind === 'archive' ? (
        <ArchiveDialog
          ingredient={dialog.ingredient}
          archive={dialog.archive}
          onClose={close}
          onDone={(ingredient) => {
            setNotice(
              ingredient.isArchived ? `${ingredient.name} was archived.` : `${ingredient.name} is active again.`,
            );
            close();
          }}
        />
      ) : null}
    </div>
  );
}

function QuantityField({
  label,
  unit,
  value,
  inputUnit,
  onValue,
  onInputUnit,
  error,
  hint,
  disabled,
  required = false,
}: {
  label: string;
  unit: IngredientUnit;
  value: string;
  inputUnit: InputUnit;
  onValue: (value: string) => void;
  onInputUnit: (unit: InputUnit) => void;
  error?: string | undefined;
  hint: string;
  disabled: boolean;
  required?: boolean;
}) {
  const inputId = useId();
  const unitId = useId();
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;
  return (
    <div>
      <label htmlFor={inputId} className="block text-sm font-medium">
        {label}
        {required ? (
          <span className="ml-0.5 text-danger" aria-hidden="true">
            *
          </span>
        ) : null}
      </label>
      <div className="mt-2 flex gap-2">
        <TextInput
          id={inputId}
          inputMode="decimal"
          autoComplete="off"
          maxLength={24}
          value={value}
          disabled={disabled}
          aria-describedby={error ? `${hintId} ${errorId}` : hintId}
          aria-invalid={error ? true : undefined}
          required={required}
          onChange={(e) => {
            onValue(e.target.value);
          }}
        />
        <label htmlFor={unitId} className="sr-only">{`${label} unit`}</label>
        <select
          id={unitId}
          value={inputUnit}
          disabled={disabled || INPUT_UNITS[unit].length === 1}
          onChange={(e) => {
            onInputUnit(e.target.value as InputUnit);
          }}
          className="h-11 w-24 shrink-0 rounded-xl border border-line bg-surface px-3 text-sm"
        >
          {INPUT_UNITS[unit].map((u) => (
            <option key={u} value={u}>
              {u}
            </option>
          ))}
        </select>
      </div>
      <p id={hintId} className="mt-1.5 text-xs text-ink-muted">
        {hint}
      </p>
      {error ? (
        <p id={errorId} className="mt-1.5 text-xs font-medium text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function savedHint(value: string, inputUnit: InputUnit, unit: IngredientUnit, fallback: string): string {
  if (value.trim() === '') return fallback;
  const converted = toBaseQuantity(value, inputUnit, unit);
  return converted.ok ? `Saved as ${formatQuantity(converted.value)} ${BASE_SYMBOL[unit]}.` : fallback;
}

function IngredientFormDialog({
  ingredient,
  onClose,
  onSaved,
}: {
  ingredient: Ingredient | null;
  onClose: () => void;
  onSaved: (ingredient: Ingredient, created: boolean) => void;
}) {
  const create = useCreateIngredient();
  const update = useUpdateIngredient();
  const [name, setName] = useState(ingredient?.name ?? '');
  const [unit, setUnit] = useState<IngredientUnit>(ingredient?.unit ?? 'G');
  const [stock, setStock] = useState('');
  const [stockUnit, setStockUnit] = useState<InputUnit>(INPUT_UNITS[ingredient?.unit ?? 'G'][0] ?? 'g');
  const [minimum, setMinimum] = useState(ingredient ? editableQuantity(ingredient.minimumStock) : '');
  const [minimumUnit, setMinimumUnit] = useState<InputUnit>(INPUT_UNITS[ingredient?.unit ?? 'G'][0] ?? 'g');
  const [errors, setErrors] = useState<{ name?: string; stock?: string; minimum?: string }>({});
  const [formError, setFormError] = useState<string | null>(null);
  const busy = create.isPending || update.isPending;
  const unitLocked = ingredient?.unitLocked ?? false;

  function changeUnit(next: IngredientUnit) {
    setUnit(next);
    const base = INPUT_UNITS[next][0] ?? 'g';
    setStockUnit(base);
    setMinimumUnit(base);
  }

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleanName = normalizeNameInput(name);
    const next: typeof errors = {};
    if (!cleanName) next.name = 'Enter the ingredient name.';
    else if (Array.from(cleanName).length > NAME_MAX) next.name = `Use at most ${String(NAME_MAX)} characters.`;
    const minimumResult = toBaseQuantity(minimum === '' ? '0' : minimum, minimumUnit, unit);
    if (!minimumResult.ok) next.minimum = minimumResult.error;
    const stockResult = ingredient === null ? toBaseQuantity(stock === '' ? '0' : stock, stockUnit, unit) : null;
    if (stockResult && !stockResult.ok) next.stock = stockResult.error;
    setErrors(next);
    if (next.name || next.minimum || next.stock || !minimumResult.ok) return;
    setFormError(null);
    const onError = (error: unknown) => {
      setFormError(errorMessage(error));
    };

    if (ingredient === null) {
      if (!stockResult?.ok) return;
      create.mutate(
        { name: cleanName, unit, initialStock: stockResult.value, minimumStock: minimumResult.value },
        {
          onSuccess: (created) => {
            onSaved(created, true);
          },
          onError,
        },
      );
      return;
    }

    const changes: IngredientChanges = {};
    if (cleanName !== ingredient.name) changes.name = cleanName;
    if (unit !== ingredient.unit) changes.unit = unit;
    if (minimumResult.value !== editableQuantity(ingredient.minimumStock)) changes.minimumStock = minimumResult.value;
    if (Object.keys(changes).length === 0) {
      onClose();
      return;
    }
    update.mutate(
      { id: ingredient.id, changes },
      {
        onSuccess: (saved) => {
          onSaved(saved, false);
        },
        onError,
      },
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={ingredient ? `Edit ${ingredient.name}` : 'Add ingredient'}
      description={
        ingredient
          ? 'Stock changes are recorded with Stock In & Adjustments, so stock is not edited here.'
          : 'Initial stock is recorded once as an audited stock movement.'
      }
    >
      <form noValidate onSubmit={handleSubmit} className="space-y-5">
        {formError ? (
          <p role="alert" className="rounded-xl border border-danger/30 bg-danger/8 px-4 py-3 text-sm text-danger">
            {formError}
          </p>
        ) : null}
        <FormField label="Name" error={errors.name} required>
          <TextInput
            autoComplete="off"
            maxLength={NAME_MAX * 2}
            value={name}
            disabled={busy}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </FormField>
        <FormField
          label="Unit"
          hint={
            unitLocked
              ? 'The unit is locked because this ingredient has stock or has been used. Archive it and add a new one if the unit is wrong.'
              : 'Stock is always stored in grams, millilitres or pieces.'
          }
        >
          <Select
            value={unit}
            disabled={busy || unitLocked}
            onChange={(e) => {
              changeUnit(e.target.value as IngredientUnit);
            }}
          >
            {(['G', 'ML', 'PCS'] as const).map((u) => (
              <option key={u} value={u}>
                {UNIT_LABEL[u]}
              </option>
            ))}
          </Select>
        </FormField>
        {ingredient === null ? (
          <QuantityField
            label="Initial stock"
            unit={unit}
            value={stock}
            inputUnit={stockUnit}
            onValue={setStock}
            onInputUnit={setStockUnit}
            error={errors.stock}
            hint={savedHint(stock, stockUnit, unit, 'Leave empty for zero.')}
            disabled={busy}
          />
        ) : (
          <p className="rounded-xl bg-surface-sunken px-4 py-3 text-sm text-ink-muted">
            In stock:{' '}
            <span className="font-medium text-ink tabular-nums">
              {amount(ingredient.stockQuantity, ingredient.unit)}
            </span>
          </p>
        )}
        <QuantityField
          label="Minimum stock"
          unit={unit}
          value={minimum}
          inputUnit={minimumUnit}
          onValue={setMinimum}
          onInputUnit={setMinimumUnit}
          error={errors.minimum}
          hint={savedHint(minimum, minimumUnit, unit, 'Below this level the ingredient is shown as low stock.')}
          disabled={busy}
        />
        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? <Spinner label="Saving" /> : null}
            {ingredient ? 'Save changes' : 'Add ingredient'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function ArchiveDialog({
  ingredient,
  archive,
  onClose,
  onDone,
}: {
  ingredient: Ingredient;
  archive: boolean;
  onClose: () => void;
  onDone: (ingredient: Ingredient) => void;
}) {
  const update = useUpdateIngredient();
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog
      open
      onClose={onClose}
      title={archive ? `Archive ${ingredient.name}?` : `Unarchive ${ingredient.name}?`}
      description={
        archive
          ? 'Archived ingredients stay in your history but cannot be added to recipes or used for new stock changes.'
          : 'The ingredient can be used in recipes and stock changes again.'
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={update.isPending}>
            Cancel
          </Button>
          <Button
            className={
              archive ? 'bg-danger text-white hover:bg-danger/90 active:bg-danger dark:text-surface' : undefined
            }
            disabled={update.isPending}
            onClick={() => {
              setError(null);
              update.mutate(
                { id: ingredient.id, changes: { isArchived: archive } },
                {
                  onSuccess: onDone,
                  onError: (e) => {
                    setError(errorMessage(e));
                  },
                },
              );
            }}
          >
            {update.isPending ? <Spinner label="Saving" /> : null}
            {archive ? 'Archive' : 'Unarchive'}
          </Button>
        </>
      }
    >
      {error ? (
        <p role="alert" className="rounded-xl border border-danger/30 bg-danger/8 px-4 py-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}
