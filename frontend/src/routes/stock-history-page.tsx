import { useId, useState } from 'react';
import { Button } from '../components/ui/button';
import { type Column, DataTable } from '../components/ui/data-table';
import { Select } from '../components/ui/form-field';
import { PageHeader } from '../components/ui/page-header';
import { Spinner } from '../components/ui/spinner';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/states';
import { StatusBadge, type StatusTone } from '../components/ui/status-badge';
import { BASE_SYMBOL, formatQuantity } from '../features/ingredients/quantity-input';
import { useIngredientsList } from '../features/ingredients/use-ingredients';
import { type Movement, type MovementType, TYPE_LABEL } from '../features/inventory/inventory-api';
import { useMovementHistory } from '../features/inventory/use-inventory';

const TYPES: MovementType[] = ['INITIAL_STOCK', 'STOCK_IN', 'WASTE', 'ADJUSTMENT', 'STOCK_OUT'];
const TYPE_TONE: Record<MovementType, StatusTone> = {
  INITIAL_STOCK: 'inactive',
  STOCK_IN: 'success',
  STOCK_OUT: 'inactive',
  ADJUSTMENT: 'warning',
  WASTE: 'danger',
};
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const signed = (m: Movement) =>
  `${m.quantityDelta.startsWith('-') ? '' : '+'}${formatQuantity(m.quantityDelta)} ${BASE_SYMBOL[m.unit]}`;

/** F08 stock history: every movement, newest first, including archived ingredients. Names shown are current names. */
export function StockHistoryPage() {
  const ingredients = useIngredientsList();
  const [ingredientId, setIngredientId] = useState('');
  const [type, setType] = useState<MovementType | ''>('');
  const history = useMovementHistory({
    ...(ingredientId ? { ingredientId } : {}),
    ...(type ? { type } : {}),
  });
  const ingredientFilterId = useId();
  const typeFilterId = useId();
  const rows = history.data?.pages.flatMap((p) => p.movements) ?? [];

  const columns: Column<Movement>[] = [
    {
      key: 'when',
      header: 'When',
      cell: (m) => <time dateTime={m.createdAt}>{dateTime.format(new Date(m.createdAt))}</time>,
    },
    { key: 'ingredient', header: 'Ingredient', cell: (m) => <span className="font-medium">{m.ingredientName}</span> },
    {
      key: 'type',
      header: 'Type',
      cell: (m) => <StatusBadge tone={TYPE_TONE[m.type]}>{TYPE_LABEL[m.type]}</StatusBadge>,
    },
    { key: 'change', header: 'Change', align: 'right', cell: (m) => <span className="tabular-nums">{signed(m)}</span> },
    {
      key: 'balance',
      header: 'Stock after',
      align: 'right',
      cell: (m) => <span className="tabular-nums">{`${formatQuantity(m.balanceAfter)} ${BASE_SYMBOL[m.unit]}`}</span>,
    },
    { key: 'reason', header: 'Reason', cell: (m) => <span className="text-ink-muted">{m.reason ?? '-'}</span> },
    { key: 'by', header: 'By', cell: (m) => m.actor.fullName },
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Inventory"
        title="Stock History"
        description="Every stock movement, newest first. Movements are permanent and cannot be edited or deleted."
      />
      <div className="flex flex-col gap-3 rounded-(--radius-card) border border-line bg-surface-raised p-3 shadow-(--shadow-card) sm:flex-row">
        <div className="sm:w-64">
          <label htmlFor={ingredientFilterId} className="block text-[0.8125rem] font-medium">
            Ingredient
          </label>
          <Select
            id={ingredientFilterId}
            className="mt-1.5"
            value={ingredientId}
            onChange={(e) => {
              setIngredientId(e.target.value);
            }}
          >
            <option value="">All ingredients</option>
            {(ingredients.data ?? []).map((i) => (
              <option key={i.id} value={i.id}>
                {i.isArchived ? `${i.name} (archived)` : i.name}
              </option>
            ))}
          </Select>
        </div>
        <div className="sm:w-52">
          <label htmlFor={typeFilterId} className="block text-[0.8125rem] font-medium">
            Type
          </label>
          <Select
            id={typeFilterId}
            className="mt-1.5"
            value={type}
            onChange={(e) => {
              setType(e.target.value as MovementType | '');
            }}
          >
            <option value="">All types</option>
            {TYPES.map((t) => (
              <option key={t} value={t}>
                {TYPE_LABEL[t]}
              </option>
            ))}
          </Select>
        </div>
      </div>

      {history.isPending ? (
        <div className="space-y-3" aria-busy="true">
          <span className="sr-only" role="status">
            Loading stock history
          </span>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-12" />
          ))}
        </div>
      ) : history.isError ? (
        <ErrorState
          title="Stock history could not be loaded"
          message={history.error instanceof Error ? history.error.message : 'Please try again.'}
          onRetry={() => void history.refetch()}
        />
      ) : (
        <div className="space-y-3">
          <DataTable
            caption="Stock movements"
            stickyFirstColumn
            columns={columns}
            rows={rows}
            getRowKey={(m) => m.id}
            empty={
              <EmptyState icon="history" title="No stock movements yet" description="Stock changes will appear here." />
            }
          />
          {history.hasNextPage ? (
            <div className="flex justify-center">
              <Button
                variant="secondary"
                disabled={history.isFetchingNextPage}
                onClick={() => void history.fetchNextPage()}
              >
                {history.isFetchingNextPage ? <Spinner label="Loading more" /> : null}
                Load more
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
