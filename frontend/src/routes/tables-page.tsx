import { type SubmitEvent, useId, useState } from 'react';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { Dialog } from '../components/ui/dialog';
import { FormField, TextInput } from '../components/ui/form-field';
import { Icon } from '../components/ui/icon';
import { PageHeader } from '../components/ui/page-header';
import { Spinner } from '../components/ui/spinner';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/states';
import { StatusBadge } from '../components/ui/status-badge';
import { OrderingLinkDialog, type OrderingLinkState } from '../features/tables/ordering-link-dialog';
import {
  createTable,
  normalizeLabelInput,
  type RestaurantTable,
  rotateOrderingLink,
  TABLE_LABEL_MAX,
  TABLE_NUMBER_MAX,
  TABLE_NUMBER_MIN,
  type TableChanges,
  tableTitle,
} from '../features/tables/tables-api';
import { useOneTimeLinkRequest, useTablesList, useUpdateTable } from '../features/tables/use-tables';
import { ApiError } from '../lib/api-client';
import { cn } from '../lib/cn';

const FILTERS = ['ALL', 'ACTIVE', 'INACTIVE', 'OCCUPIED', 'AVAILABLE'] as const;
type Filter = (typeof FILTERS)[number];
const FILTER_LABEL: Record<Filter, string> = {
  ALL: 'All',
  ACTIVE: 'Active',
  INACTIVE: 'Inactive',
  OCCUPIED: 'Occupied',
  AVAILABLE: 'Available',
};
const matchesFilter = (t: RestaurantTable, f: Filter): boolean =>
  f === 'ALL' ||
  (f === 'ACTIVE' && t.isActive) ||
  (f === 'INACTIVE' && !t.isActive) ||
  (f === 'OCCUPIED' && t.occupancy === 'OCCUPIED') ||
  (f === 'AVAILABLE' && t.occupancy === 'AVAILABLE');

const dateTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function errorMessage(error: unknown, fallback = 'The change could not be saved. Please try again.'): string {
  if (error instanceof ApiError) {
    if (error.status === null) return error.message;
    if (error.status === 401) return 'Your session has ended. Please sign in again.';
    if (error.status === 429) return 'Too many requests. Please wait a moment and try again.';
    if (error.message !== 'The request failed.') return error.message;
  }
  return fallback;
}

type DialogState =
  | { kind: 'create' }
  | { kind: 'edit'; table: RestaurantTable }
  | { kind: 'active'; table: RestaurantTable; activate: boolean }
  | { kind: 'rotate'; table: RestaurantTable }
  | null;

/** F06 Owner tables management. All data comes from /api/v1/tables; the API enforces OWNER-only changes. */
export function TablesPage() {
  const list = useTablesList();
  const [filter, setFilter] = useState<Filter>('ALL');
  const [search, setSearch] = useState('');
  const [dialog, setDialog] = useState<DialogState>(null);
  const [linkState, setLinkState] = useState<OrderingLinkState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const searchId = useId();

  const tables = list.data ?? [];
  const query = search.trim().toLowerCase();
  const searched = query
    ? tables.filter((t) => String(t.number).includes(query) || (t.label ?? '').toLowerCase().includes(query))
    : tables;
  const counts = Object.fromEntries(
    FILTERS.map((f) => [f, searched.filter((t) => matchesFilter(t, f)).length]),
  ) as Record<Filter, number>;
  const visible = searched.filter((t) => matchesFilter(t, filter));
  const close = () => {
    setDialog(null);
  };
  const showLink = (state: OrderingLinkState) => {
    setDialog(null);
    setLinkState(state);
  };

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Restaurant"
        title="Tables"
        description="Add your tables, print each table's QR code for customer ordering, and see which tables are occupied."
        actions={
          <Button
            onClick={() => {
              setNotice(null);
              setDialog({ kind: 'create' });
            }}
          >
            <Icon name="plus" className="size-4" />
            Add table
          </Button>
        }
      />

      <p role="status" aria-live="polite" className={cn('text-sm', notice ? 'animate-fade-up' : 'sr-only')}>
        {notice}
      </p>

      {list.isPending ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-busy="true">
          <span className="sr-only" role="status">
            Loading tables
          </span>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-44" />
          ))}
        </div>
      ) : list.isError ? (
        <ErrorState
          title="Tables could not be loaded"
          message={errorMessage(list.error, 'Please try again.')}
          onRetry={() => {
            void list.refetch();
          }}
        />
      ) : tables.length === 0 ? (
        <EmptyState
          icon="table"
          title="No tables yet"
          description="Add your first table. Each table gets its own QR code that customers scan to order."
        />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div role="group" aria-label="Filter tables" className="flex flex-wrap gap-2">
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
                Search tables
              </label>
              <Icon name="search" className="pointer-events-none absolute top-3 left-3.5 size-5 text-ink-muted" />
              <input
                id={searchId}
                type="search"
                value={search}
                placeholder="Search by number or label"
                autoComplete="off"
                onChange={(e) => {
                  setSearch(e.target.value);
                }}
                className="block h-11 w-full rounded-xl border border-line bg-surface pr-3.5 pl-11 text-sm transition-colors focus:border-brand-500"
              />
            </div>
          </div>

          {visible.length === 0 ? (
            <EmptyState
              icon="search"
              title="No matching tables"
              description="Try another search or filter to see the rest of your tables."
            />
          ) : (
            <ul aria-label="Restaurant tables" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {visible.map((t) => (
                <li key={t.id} className="animate-fade-up motion-reduce:animate-none">
                  <TableCard
                    table={t}
                    onEdit={() => {
                      setNotice(null);
                      setDialog({ kind: 'edit', table: t });
                    }}
                    onToggle={() => {
                      setNotice(null);
                      setDialog({ kind: 'active', table: t, activate: !t.isActive });
                    }}
                    onRotate={() => {
                      setNotice(null);
                      setDialog({ kind: 'rotate', table: t });
                    }}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {dialog?.kind === 'create' || dialog?.kind === 'edit' ? (
        <TableFormDialog
          table={dialog.kind === 'edit' ? dialog.table : null}
          onClose={close}
          onCreated={showLink}
          onSaved={(table) => {
            setNotice(`${tableTitle(table)} was updated.`);
            close();
          }}
          onInterrupted={() => {
            setNotice('If the table was created, use "New link" on its card to get an ordering link.');
          }}
        />
      ) : null}

      {dialog?.kind === 'active' ? (
        <ActiveDialog
          table={dialog.table}
          activate={dialog.activate}
          onClose={close}
          onDone={(table) => {
            setNotice(
              table.isActive
                ? `${tableTitle(table)} accepts new orders again.`
                : `${tableTitle(table)} no longer accepts new orders.`,
            );
            close();
          }}
        />
      ) : null}

      {dialog?.kind === 'rotate' ? <RotateDialog table={dialog.table} onClose={close} onRotated={showLink} /> : null}

      <OrderingLinkDialog
        state={linkState}
        onClose={() => {
          setLinkState(null);
        }}
      />
    </div>
  );
}

function TableCard({
  table,
  onEdit,
  onToggle,
  onRotate,
}: {
  table: RestaurantTable;
  onEdit: () => void;
  onToggle: () => void;
  onRotate: () => void;
}) {
  const titleId = useId();
  const name = tableTitle(table);
  return (
    <Card
      aria-labelledby={titleId}
      className={cn('flex h-full flex-col gap-4 transition-shadow hover:shadow-lg', !table.isActive && 'opacity-80')}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id={titleId} className="font-display text-xl font-semibold tracking-tight">
            {name}
          </h2>
          <p className="truncate text-sm text-ink-muted">{table.label ?? 'No label'}</p>
        </div>
        <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand-700 dark:bg-brand-900/40 dark:text-brand-200">
          <Icon name="table" />
        </span>
      </div>
      <div className="flex flex-wrap gap-2">
        <StatusBadge tone={table.isActive ? 'success' : 'inactive'}>
          {table.isActive ? 'Active' : 'Inactive'}
        </StatusBadge>
        <StatusBadge tone={table.occupancy === 'OCCUPIED' ? 'warning' : 'inactive'}>
          {table.occupancy === 'OCCUPIED'
            ? `Occupied · ${String(table.openOrderCount)} open order${table.openOrderCount === 1 ? '' : 's'}`
            : 'Available'}
        </StatusBadge>
      </div>
      <p className="text-xs text-ink-muted">
        {table.orderingLinkIssuedAt
          ? `Ordering link issued ${dateTimeFormat.format(new Date(table.orderingLinkIssuedAt))}`
          : 'No ordering link yet'}
      </p>
      <div className="mt-auto flex flex-wrap gap-1 border-t border-line pt-3">
        <Button variant="ghost" className="h-11" aria-label={`Edit ${name}`} onClick={onEdit}>
          <Icon name="edit" className="size-4" />
          Edit
        </Button>
        <Button variant="ghost" className="h-11" aria-label={`New ordering link for ${name}`} onClick={onRotate}>
          <Icon name="qr" className="size-4" />
          New link
        </Button>
        <Button
          variant="ghost"
          className={cn('h-11', table.isActive && 'text-danger hover:text-danger')}
          aria-label={`${table.isActive ? 'Deactivate' : 'Reactivate'} ${name}`}
          onClick={onToggle}
        >
          {table.isActive ? 'Deactivate' : 'Reactivate'}
        </Button>
      </div>
    </Card>
  );
}

function TableFormDialog({
  table,
  onClose,
  onCreated,
  onSaved,
  onInterrupted,
}: {
  table: RestaurantTable | null;
  onClose: () => void;
  onCreated: (state: OrderingLinkState) => void;
  onSaved: (table: RestaurantTable) => void;
  onInterrupted: () => void;
}) {
  const create = useOneTimeLinkRequest();
  const update = useUpdateTable();
  const [numberText, setNumberText] = useState(table ? String(table.number) : '');
  const [label, setLabel] = useState(table?.label ?? '');
  const [errors, setErrors] = useState<{ number?: string; label?: string }>({});
  const [formError, setFormError] = useState<string | null>(null);
  const busy = create.pending || update.isPending;

  function cancel() {
    if (create.pending) {
      // Discard any late response: its one-time link must never be shown after the dialog closed.
      create.cancel();
      onInterrupted();
    }
    onClose();
  }

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = numberText.trim();
    const number = Number(trimmed);
    const name = normalizeLabelInput(label);
    const next: typeof errors = {};
    if (!/^\d{1,4}$/.test(trimmed) || number < TABLE_NUMBER_MIN || number > TABLE_NUMBER_MAX) {
      next.number = `Enter a whole number from ${String(TABLE_NUMBER_MIN)} to ${String(TABLE_NUMBER_MAX)}.`;
    }
    if (Array.from(name).length > TABLE_LABEL_MAX) next.label = `Use at most ${String(TABLE_LABEL_MAX)} characters.`;
    setErrors(next);
    if (next.number || next.label) return;
    setFormError(null);

    if (table === null) {
      const result = await create.run((signal) => createTable({ number, label: name === '' ? null : name }, signal));
      if (result === null) return;
      if (result.ok) {
        onCreated({
          tableNumber: result.value.table.number,
          label: result.value.table.label,
          link: result.value.orderingLink,
          reason: 'created',
        });
      } else {
        setFormError(errorMessage(result.error));
      }
      return;
    }

    const changes: TableChanges = {};
    if (number !== table.number) changes.number = number;
    if ((name === '' ? null : name) !== table.label) changes.label = name === '' ? null : name;
    if (Object.keys(changes).length === 0) {
      onClose();
      return;
    }
    update.mutate(
      { id: table.id, changes },
      {
        onSuccess: onSaved,
        onError: (error) => {
          setFormError(errorMessage(error));
        },
      },
    );
  }

  return (
    <Dialog
      open
      onClose={cancel}
      title={table ? `Edit ${tableTitle(table)}` : 'Add table'}
      description={
        table
          ? 'Changing the number or label does not change the ordering link or its QR code.'
          : 'A unique ordering link and QR code are created with the table and shown once.'
      }
    >
      <form
        noValidate
        onSubmit={(e) => {
          void handleSubmit(e);
        }}
        className="space-y-5"
      >
        {formError ? (
          <p role="alert" className="rounded-xl border border-danger/30 bg-danger/8 px-4 py-3 text-sm text-danger">
            {formError}
          </p>
        ) : null}
        <FormField label="Table number" error={errors.number} required hint="A whole number from 1 to 9999.">
          <TextInput
            inputMode="numeric"
            autoComplete="off"
            maxLength={4}
            value={numberText}
            disabled={busy}
            onChange={(e) => {
              setNumberText(e.target.value);
            }}
          />
        </FormField>
        <FormField label="Label (optional)" error={errors.label} hint="For example: Window, Patio or Family room.">
          <TextInput
            autoComplete="off"
            maxLength={TABLE_LABEL_MAX * 2}
            value={label}
            disabled={busy}
            onChange={(e) => {
              setLabel(e.target.value);
            }}
          />
        </FormField>
        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <Button variant="secondary" onClick={cancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? <Spinner label="Saving" /> : null}
            {table ? 'Save changes' : 'Create table'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function ActiveDialog({
  table,
  activate,
  onClose,
  onDone,
}: {
  table: RestaurantTable;
  activate: boolean;
  onClose: () => void;
  onDone: (table: RestaurantTable) => void;
}) {
  const update = useUpdateTable();
  const [error, setError] = useState<string | null>(null);
  const name = tableTitle(table);
  const occupied = table.occupancy === 'OCCUPIED';

  return (
    <Dialog
      open
      onClose={onClose}
      title={activate ? `Reactivate ${name}?` : `Deactivate ${name}?`}
      description={
        activate
          ? 'Customers can place new orders at this table again with its current QR code.'
          : 'Customers can no longer place new orders at this table. Its QR code stays the same.'
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={update.isPending}>
            Cancel
          </Button>
          <Button
            className={
              activate ? undefined : 'bg-danger text-white hover:bg-danger/90 active:bg-danger dark:text-surface'
            }
            disabled={update.isPending}
            onClick={() => {
              setError(null);
              update.mutate(
                { id: table.id, changes: { isActive: activate } },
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
            {activate ? 'Reactivate' : 'Deactivate'}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {!activate && occupied ? (
          <p className="flex gap-2 rounded-xl bg-warning/12 px-4 py-3 text-sm text-warning">
            <Icon name="alert" className="mt-0.5 size-4" />
            {`This table has ${String(table.openOrderCount)} open order${table.openOrderCount === 1 ? '' : 's'}. ${
              table.openOrderCount === 1 ? 'It continues' : 'They continue'
            } normally; only new orders are blocked.`}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="rounded-xl border border-danger/30 bg-danger/8 px-4 py-3 text-sm text-danger">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

function RotateDialog({
  table,
  onClose,
  onRotated,
}: {
  table: RestaurantTable;
  onClose: () => void;
  onRotated: (state: OrderingLinkState) => void;
}) {
  const rotate = useOneTimeLinkRequest();
  const [error, setError] = useState<string | null>(null);
  const name = tableTitle(table);

  function cancel() {
    rotate.cancel();
    onClose();
  }

  async function confirm() {
    setError(null);
    const result = await rotate.run((signal) => rotateOrderingLink(table.id, table.orderingLinkIssuedAt, signal));
    if (result === null) return;
    if (result.ok) {
      onRotated({
        tableNumber: result.value.table.number,
        label: result.value.table.label,
        link: result.value.orderingLink,
        reason: 'rotated',
      });
    } else {
      setError(errorMessage(result.error));
    }
  }

  return (
    <Dialog
      open
      onClose={cancel}
      title={`Create a new ordering link for ${name}?`}
      description="The new link and QR code are shown once. You will need to print and place the new QR code."
      footer={
        <>
          <Button variant="secondary" onClick={cancel}>
            Cancel
          </Button>
          <Button
            className="bg-danger text-white hover:bg-danger/90 active:bg-danger dark:text-surface"
            disabled={rotate.pending}
            onClick={() => {
              void confirm();
            }}
          >
            {rotate.pending ? <Spinner label="Creating link" /> : <Icon name="refresh" className="size-4" />}
            Replace link
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="flex gap-2 rounded-xl bg-warning/12 px-4 py-3 text-sm text-warning">
          <Icon name="alert" className="mt-0.5 size-4" />
          {table.orderingLinkIssuedAt
            ? `Previously printed QR codes for ${name} stop working immediately.`
            : `${name} has no ordering link yet.`}
        </p>
        {error ? (
          <p role="alert" className="rounded-xl border border-danger/30 bg-danger/8 px-4 py-3 text-sm text-danger">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
