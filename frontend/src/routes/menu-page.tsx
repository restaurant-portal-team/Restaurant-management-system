import { type SubmitEvent, useId, useState } from 'react';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { type Column, DataTable } from '../components/ui/data-table';
import { Dialog } from '../components/ui/dialog';
import { FormField, Select, TextInput } from '../components/ui/form-field';
import { Icon } from '../components/ui/icon';
import { PageHeader } from '../components/ui/page-header';
import { Spinner } from '../components/ui/spinner';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/states';
import { StatusBadge, type StatusTone } from '../components/ui/status-badge';
import {
  type ItemStatus,
  type MenuCategory,
  type MenuItem,
  type MenuItemChanges,
  normalizeNameInput,
  STATUS_LABEL,
} from '../features/menu/menu-api';
import { editablePrice, formatPrice, parsePriceInput } from '../features/menu/money';
import {
  useCreateCategory,
  useCreateMenuItem,
  useMenuCategories,
  useMenuItems,
  useUpdateCategory,
  useUpdateMenuItem,
} from '../features/menu/use-menu';
import { DishThumbnail } from '../features/images/dish-thumbnail';
import { ImageUploadPanel } from '../features/images/image-upload-panel';
import { useMyProfile } from '../features/images/use-images';
import { ApiError } from '../lib/api-client';
import { cn } from '../lib/cn';
import { RecipeDialog } from './recipe-dialog';

const CATEGORY_NAME_MAX = 80;
const ITEM_NAME_MAX = 120;
const DESCRIPTION_MAX = 500;
const STATUS_TONE: Record<ItemStatus, StatusTone> = { draft: 'neutral', available: 'success', archived: 'inactive' };
const FILTERS = ['all', 'draft', 'available', 'archived'] as const;
type Filter = (typeof FILTERS)[number];
const FILTER_LABEL: Record<Filter, string> = { all: 'All', draft: 'Draft', available: 'On menu', archived: 'Archived' };
const RECIPE_HINT = 'Add a recipe first (use the Recipe button).';
const alertClasses = 'rounded-xl border border-danger/30 bg-danger/8 px-4 py-3 text-sm text-danger';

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
  | { kind: 'category'; category: MenuCategory | null }
  | { kind: 'item'; item: MenuItem | null }
  | { kind: 'archive'; item: MenuItem; archive: boolean }
  | { kind: 'recipe'; item: MenuItem }
  | { kind: 'photo'; item: MenuItem }
  | null;

/** F09 Owner menu management. Data comes from /api/v1/menu/categories and /api/v1/menu-items (OWNER only). */
export function MenuPage() {
  const categories = useMenuCategories();
  const items = useMenuItems();
  const updateItem = useUpdateMenuItem();
  const updateCategory = useUpdateCategory();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [search, setSearch] = useState('');
  const searchId = useId();
  const categoryFilterId = useId();

  const allCategories = categories.data ?? [];
  const imageUploadsEnabled = useMyProfile().data?.imageUploadsEnabled ?? false;
  const query = normalizeNameInput(search).toLowerCase();
  const scoped = (items.data ?? []).filter(
    (i) => (!categoryFilter || i.categoryId === categoryFilter) && (!query || i.name.toLowerCase().includes(query)),
  );
  const counts = Object.fromEntries(
    FILTERS.map((f) => [f, scoped.filter((i) => f === 'all' || i.status === f).length]),
  ) as Record<Filter, number>;
  const rows = scoped.filter((i) => filter === 'all' || i.status === filter);
  const close = () => {
    setDialog(null);
  };
  /** The dish's image from the latest list (refreshed after an upload), not the snapshot the dialog opened with. */
  const currentImage = (item: MenuItem) => (items.data ?? []).find((i) => i.id === item.id)?.imageUrl ?? null;
  const done = (message: string) => {
    setDialog(null);
    setNotice(message);
  };

  function toggleAvailability(item: MenuItem) {
    setNotice(null);
    setPageError(null);
    updateItem.mutate(
      { id: item.id, changes: { isAvailable: !item.isAvailable } },
      {
        onSuccess: (saved) => {
          setNotice(saved.isAvailable ? `${saved.name} is now on the menu.` : `${saved.name} was taken off the menu.`);
        },
        onError: (e) => {
          setPageError(errorMessage(e));
        },
      },
    );
  }

  function toggleCategory(category: MenuCategory) {
    setNotice(null);
    setPageError(null);
    updateCategory.mutate(
      { id: category.id, changes: { isActive: !category.isActive } },
      {
        onSuccess: (saved) => {
          setNotice(
            saved.isActive
              ? `${saved.name} is active again.`
              : `${saved.name} is inactive: its dishes are hidden from customers.`,
          );
        },
        onError: (e) => {
          setPageError(errorMessage(e));
        },
      },
    );
  }

  const columns: Column<MenuItem>[] = [
    {
      key: 'dish',
      header: 'Dish',
      cell: (i) => (
        <div className="flex min-w-52 items-center gap-3">
          {i.imageUrl ? (
            <DishThumbnail url={i.imageUrl} className="size-11" />
          ) : (
            <span
              className="grid size-11 shrink-0 place-items-center rounded-xl bg-surface-sunken text-ink-muted"
              aria-hidden="true"
            >
              <Icon name="menuBook" className="size-5" />
            </span>
          )}
          <div className="min-w-0">
            <p className="font-medium">{i.name}</p>
            {i.description ? <p className="line-clamp-1 text-xs text-ink-muted">{i.description}</p> : null}
          </div>
        </div>
      ),
    },
    { key: 'category', header: 'Category', cell: (i) => i.categoryName },
    {
      key: 'price',
      header: 'Price',
      align: 'right',
      cell: (i) => <span className="tabular-nums">{formatPrice(i.price)}</span>,
    },
    {
      key: 'status',
      header: 'Status',
      cell: (i) => (
        <div className="space-y-1">
          <StatusBadge tone={STATUS_TONE[i.status]}>{STATUS_LABEL[i.status]}</StatusBadge>
          {i.status === 'draft' && !i.hasRecipe ? <p className="text-xs text-ink-muted">Recipe needed</p> : null}
        </div>
      ),
    },
    {
      key: 'menu',
      header: 'On menu',
      cell: (i) => {
        const blocked = i.isArchived || (!i.isAvailable && !i.hasRecipe);
        const hintId = `menu-hint-${i.id}`;
        return (
          <div className="flex items-center gap-2">
            <button
              type="button"
              role="switch"
              aria-checked={i.isAvailable}
              aria-label={`Show ${i.name} on the menu`}
              aria-describedby={blocked ? hintId : undefined}
              disabled={blocked || updateItem.isPending}
              title={blocked ? (i.isArchived ? 'Unarchive the dish first.' : RECIPE_HINT) : undefined}
              onClick={() => {
                toggleAvailability(i);
              }}
              className={cn(
                'relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border transition-colors',
                'disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none',
                i.isAvailable ? 'border-brand-600 bg-brand-600' : 'border-line bg-surface-sunken',
              )}
            >
              <span
                className={cn(
                  'inline-block size-5 rounded-full bg-white shadow transition-transform motion-reduce:transition-none',
                  i.isAvailable ? 'translate-x-6' : 'translate-x-1',
                )}
              />
            </button>
            {blocked ? (
              <span id={hintId} className="sr-only">
                {i.isArchived ? 'Unarchive the dish first.' : RECIPE_HINT}
              </span>
            ) : null}
          </div>
        );
      },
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
            aria-label={`Recipe for ${i.name}`}
            onClick={() => {
              setNotice(null);
              setDialog({ kind: 'recipe', item: i });
            }}
          >
            <Icon name="list" className="size-4" />
            <span className="hidden sm:inline">Recipe</span>
          </Button>
          <Button
            variant="ghost"
            className="h-11"
            aria-label={`Photo for ${i.name}`}
            onClick={() => {
              setNotice(null);
              setDialog({ kind: 'photo', item: i });
            }}
          >
            <Icon name="image" className="size-4" />
            <span className="hidden sm:inline">Photo</span>
          </Button>
          <Button
            variant="ghost"
            className="h-11"
            aria-label={`Edit ${i.name}`}
            onClick={() => {
              setNotice(null);
              setDialog({ kind: 'item', item: i });
            }}
          >
            <Icon name="edit" className="size-4" />
            <span className="hidden sm:inline">Edit</span>
          </Button>
          <Button
            variant="ghost"
            className="h-11"
            aria-label={`${i.isArchived ? 'Unarchive' : 'Archive'} ${i.name}`}
            onClick={() => {
              setNotice(null);
              setDialog({ kind: 'archive', item: i, archive: !i.isArchived });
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
        eyebrow="Menu"
        title="Menu Management"
        description="Organise categories and dishes. Customers only see active categories and dishes that are on the menu."
        actions={
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setNotice(null);
                setDialog({ kind: 'category', category: null });
              }}
            >
              <Icon name="plus" className="size-4" />
              Add category
            </Button>
            <Button
              disabled={allCategories.length === 0}
              title={allCategories.length === 0 ? 'Add a category first.' : undefined}
              onClick={() => {
                setNotice(null);
                setDialog({ kind: 'item', item: null });
              }}
            >
              <Icon name="plus" className="size-4" />
              Add dish
            </Button>
          </div>
        }
      />

      <p role="status" aria-live="polite" className={cn('text-sm', notice ? 'animate-fade-up' : 'sr-only')}>
        {notice}
      </p>
      {pageError ? (
        <p role="alert" className={alertClasses}>
          {pageError}
        </p>
      ) : null}

      <section aria-labelledby="categories-heading" className="space-y-3">
        <h2 id="categories-heading" className="font-display text-lg font-semibold">
          Categories
        </h2>
        {categories.isPending ? (
          <Skeleton className="h-24" />
        ) : categories.isError ? (
          <ErrorState
            title="Categories could not be loaded"
            message={errorMessage(categories.error, 'Please try again.')}
            onRetry={() => void categories.refetch()}
          />
        ) : allCategories.length === 0 ? (
          <EmptyState
            icon="menuBook"
            title="No categories yet"
            description="Create a category such as Pizza or Drinks, then add dishes to it."
          />
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {allCategories.map((c) => (
              <li key={c.id} className="animate-fade-up">
                <Card className={cn('flex h-full flex-col gap-3', !c.isActive && 'opacity-75')}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate font-medium">{c.name}</p>
                      <p className="text-xs text-ink-muted">
                        {c.itemCount} {c.itemCount === 1 ? 'dish' : 'dishes'} · {c.availableCount} on menu · order{' '}
                        {c.sortOrder}
                      </p>
                    </div>
                    {c.isActive ? null : <StatusBadge tone="inactive">Inactive</StatusBadge>}
                  </div>
                  <div className="mt-auto flex flex-wrap gap-1">
                    <Button
                      variant="ghost"
                      className="h-11"
                      aria-label={`Edit category ${c.name}`}
                      onClick={() => {
                        setNotice(null);
                        setDialog({ kind: 'category', category: c });
                      }}
                    >
                      <Icon name="edit" className="size-4" />
                      Edit
                    </Button>
                    <Button
                      variant="ghost"
                      className="h-11"
                      disabled={updateCategory.isPending}
                      aria-label={`${c.isActive ? 'Deactivate' : 'Activate'} category ${c.name}`}
                      onClick={() => {
                        toggleCategory(c);
                      }}
                    >
                      {c.isActive ? 'Deactivate' : 'Activate'}
                    </Button>
                  </div>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="dishes-heading" className="space-y-4">
        <h2 id="dishes-heading" className="font-display text-lg font-semibold">
          Dishes
        </h2>
        <div className="flex flex-col gap-3 lg:flex-row lg:items-end">
          <div className="lg:w-72">
            <label htmlFor={searchId} className="block text-sm font-medium">
              Search dishes
            </label>
            <TextInput
              id={searchId}
              type="search"
              className="mt-2"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
              }}
            />
          </div>
          <div className="lg:w-56">
            <label htmlFor={categoryFilterId} className="block text-sm font-medium">
              Category
            </label>
            <Select
              id={categoryFilterId}
              className="mt-2"
              value={categoryFilter}
              onChange={(e) => {
                setCategoryFilter(e.target.value);
              }}
            >
              <option value="">All categories</option>
              {allCategories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </div>
          <div role="group" aria-label="Filter by status" className="flex flex-wrap gap-2">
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
                <span className="tabular-nums">{counts[f]}</span>
              </button>
            ))}
          </div>
        </div>

        {items.isPending ? (
          <div className="space-y-3" aria-busy="true">
            <span className="sr-only" role="status">
              Loading dishes
            </span>
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-14" />
            ))}
          </div>
        ) : items.isError ? (
          <ErrorState
            title="Dishes could not be loaded"
            message={errorMessage(items.error, 'Please try again.')}
            onRetry={() => void items.refetch()}
          />
        ) : (
          <DataTable
            caption="Dishes"
            columns={columns}
            rows={rows}
            getRowKey={(i) => i.id}
            empty={
              <EmptyState
                icon="menuBook"
                title={items.data.length === 0 ? 'No dishes yet' : 'No dishes match these filters'}
                description={
                  items.data.length === 0
                    ? 'New dishes start as drafts until they have a recipe.'
                    : 'Try another search, category or status.'
                }
              />
            }
          />
        )}
      </section>

      {dialog?.kind === 'category' ? (
        <CategoryDialog
          category={dialog.category}
          onClose={close}
          onSaved={(c, created) => {
            done(created ? `Category ${c.name} was added.` : `Category ${c.name} was saved.`);
          }}
        />
      ) : null}
      {dialog?.kind === 'item' ? (
        <ItemDialog
          item={dialog.item}
          categories={allCategories}
          onClose={close}
          onSaved={(i, created) => {
            done(created ? `${i.name} was added as a draft.` : `${i.name} was saved.`);
          }}
        />
      ) : null}
      {dialog?.kind === 'recipe' ? (
        <RecipeDialog
          item={dialog.item}
          onClose={close}
          onSaved={(result) => {
            done(
              result.takenOffMenu
                ? `The recipe for ${dialog.item.name} is empty, so the dish was taken off the menu.`
                : `Recipe for ${dialog.item.name} was saved.`,
            );
          }}
        />
      ) : null}
      {dialog?.kind === 'photo' ? (
        <Dialog
          open
          onClose={close}
          title={`Photo for ${dialog.item.name}`}
          description="Customers see this photo on the menu; kitchen and waiter tickets show a small thumbnail."
        >
          <ImageUploadPanel
            target={{ kind: 'dish', menuItemId: dialog.item.id }}
            hasImage={currentImage(dialog.item) !== null}
            enabled={imageUploadsEnabled}
            label="dish photo"
            hint="JPG, PNG or WebP, up to 5 MB. Large photos are resized to 1600 px; location data is removed."
          >
            {(preview) => (
              <DishThumbnail url={preview ?? currentImage(dialog.item)} className="size-28 rounded-2xl sm:size-32" />
            )}
          </ImageUploadPanel>
        </Dialog>
      ) : null}
      {dialog?.kind === 'archive' ? (
        <ArchiveDialog
          item={dialog.item}
          archive={dialog.archive}
          onClose={close}
          onDone={(i) => {
            done(i.isArchived ? `${i.name} was archived.` : `${i.name} was restored as a draft.`);
          }}
        />
      ) : null}
    </div>
  );
}

function CategoryDialog({
  category,
  onClose,
  onSaved,
}: {
  category: MenuCategory | null;
  onClose: () => void;
  onSaved: (category: MenuCategory, created: boolean) => void;
}) {
  const create = useCreateCategory();
  const update = useUpdateCategory();
  const [name, setName] = useState(category?.name ?? '');
  const [sortOrder, setSortOrder] = useState(category ? String(category.sortOrder) : '');
  const [errors, setErrors] = useState<{ name?: string; sortOrder?: string }>({});
  const [formError, setFormError] = useState<string | null>(null);
  const busy = create.isPending || update.isPending;

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const cleanName = normalizeNameInput(name);
    const next: typeof errors = {};
    if (!cleanName) next.name = 'Enter the category name.';
    else if (Array.from(cleanName).length > CATEGORY_NAME_MAX) {
      next.name = `Use at most ${String(CATEGORY_NAME_MAX)} characters.`;
    }
    const order = sortOrder.trim() === '' ? undefined : Number(sortOrder.trim());
    if (order !== undefined && (!/^\d{1,3}$/.test(sortOrder.trim()) || order > 999)) {
      next.sortOrder = 'Use a whole number from 0 to 999.';
    }
    setErrors(next);
    if (next.name || next.sortOrder) return;
    setFormError(null);
    const onError = (error: unknown) => {
      setFormError(errorMessage(error));
    };
    if (category === null) {
      create.mutate(
        { name: cleanName, ...(order === undefined ? {} : { sortOrder: order }) },
        {
          onSuccess: (c) => {
            onSaved(c, true);
          },
          onError,
        },
      );
      return;
    }
    const changes: { name?: string; sortOrder?: number } = {};
    if (cleanName !== category.name) changes.name = cleanName;
    if (order !== undefined && order !== category.sortOrder) changes.sortOrder = order;
    if (Object.keys(changes).length === 0) {
      onClose();
      return;
    }
    update.mutate(
      { id: category.id, changes },
      {
        onSuccess: (c) => {
          onSaved(c, false);
        },
        onError,
      },
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={category ? `Edit category ${category.name}` : 'Add category'}
      description="Categories group dishes on the customer menu."
    >
      <form noValidate onSubmit={handleSubmit} className="space-y-5">
        {formError ? (
          <p role="alert" className={alertClasses}>
            {formError}
          </p>
        ) : null}
        <FormField label="Name" error={errors.name} required>
          <TextInput
            autoComplete="off"
            maxLength={CATEGORY_NAME_MAX * 2}
            value={name}
            disabled={busy}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </FormField>
        <FormField
          label="Display order"
          error={errors.sortOrder}
          hint="Lower numbers appear first. Leave empty to add it at the end."
        >
          <TextInput
            inputMode="numeric"
            autoComplete="off"
            maxLength={3}
            value={sortOrder}
            disabled={busy}
            onChange={(e) => {
              setSortOrder(e.target.value);
            }}
          />
        </FormField>
        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? <Spinner label="Saving" /> : null}
            {category ? 'Save changes' : 'Add category'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function ItemDialog({
  item,
  categories,
  onClose,
  onSaved,
}: {
  item: MenuItem | null;
  categories: MenuCategory[];
  onClose: () => void;
  onSaved: (item: MenuItem, created: boolean) => void;
}) {
  const create = useCreateMenuItem();
  const update = useUpdateMenuItem();
  const [name, setName] = useState(item?.name ?? '');
  const [categoryId, setCategoryId] = useState(item?.categoryId ?? categories[0]?.id ?? '');
  const [price, setPrice] = useState(item ? editablePrice(item.price) : '');
  const [description, setDescription] = useState(item?.description ?? '');
  const [errors, setErrors] = useState<{ name?: string; price?: string; description?: string }>({});
  const [formError, setFormError] = useState<string | null>(null);
  const busy = create.isPending || update.isPending;
  const descriptionId = useId();
  const parsed = parsePriceInput(price);

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const cleanName = normalizeNameInput(name);
    const cleanDescription = description.normalize('NFC').replace(/\r\n?/g, '\n').trim();
    const next: typeof errors = {};
    if (!cleanName) next.name = 'Enter the dish name.';
    else if (Array.from(cleanName).length > ITEM_NAME_MAX)
      next.name = `Use at most ${String(ITEM_NAME_MAX)} characters.`;
    if (!parsed.ok) next.price = parsed.error;
    if (Array.from(cleanDescription).length > DESCRIPTION_MAX) {
      next.description = `Use at most ${String(DESCRIPTION_MAX)} characters.`;
    }
    setErrors(next);
    if (next.name || next.price || next.description || !parsed.ok) return;
    setFormError(null);
    const onError = (error: unknown) => {
      setFormError(errorMessage(error));
    };
    if (item === null) {
      create.mutate(
        {
          name: cleanName,
          categoryId,
          price: parsed.value,
          ...(cleanDescription ? { description: cleanDescription } : {}),
        },
        {
          onSuccess: (i) => {
            onSaved(i, true);
          },
          onError,
        },
      );
      return;
    }
    const changes: MenuItemChanges = {};
    if (cleanName !== item.name) changes.name = cleanName;
    if (categoryId !== item.categoryId) changes.categoryId = categoryId;
    if (parsed.value !== item.price) changes.price = parsed.value;
    if ((cleanDescription || null) !== item.description) changes.description = cleanDescription || null;
    if (Object.keys(changes).length === 0) {
      onClose();
      return;
    }
    update.mutate(
      { id: item.id, changes },
      {
        onSuccess: (i) => {
          onSaved(i, false);
        },
        onError,
      },
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={item ? `Edit ${item.name}` : 'Add dish'}
      description={
        item
          ? 'Price changes apply to new orders only; existing orders keep their original price.'
          : 'New dishes are saved as drafts. They can go on the menu once they have a recipe.'
      }
    >
      <form noValidate onSubmit={handleSubmit} className="space-y-5">
        {formError ? (
          <p role="alert" className={alertClasses}>
            {formError}
          </p>
        ) : null}
        <FormField label="Name" error={errors.name} required>
          <TextInput
            autoComplete="off"
            maxLength={ITEM_NAME_MAX * 2}
            value={name}
            disabled={busy}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </FormField>
        <FormField label="Category" required>
          <Select
            value={categoryId}
            disabled={busy}
            onChange={(e) => {
              setCategoryId(e.target.value);
            }}
          >
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.isActive ? c.name : `${c.name} (inactive)`}
              </option>
            ))}
          </Select>
        </FormField>
        <FormField
          label="Price (Rs)"
          error={errors.price}
          hint={parsed.ok ? `Customers will see ${formatPrice(parsed.value)}.` : 'For example 450 or 450.50.'}
          required
        >
          <TextInput
            inputMode="decimal"
            autoComplete="off"
            maxLength={16}
            value={price}
            disabled={busy}
            onChange={(e) => {
              setPrice(e.target.value);
            }}
          />
        </FormField>
        <div>
          <label htmlFor={descriptionId} className="block text-sm font-medium">
            Description <span className="font-normal text-ink-muted">(optional)</span>
          </label>
          <textarea
            id={descriptionId}
            rows={3}
            maxLength={DESCRIPTION_MAX * 2}
            value={description}
            disabled={busy}
            aria-invalid={errors.description ? true : undefined}
            aria-describedby={`${descriptionId}-hint`}
            onChange={(e) => {
              setDescription(e.target.value);
            }}
            className={cn(
              'mt-2 block w-full rounded-xl border border-line bg-surface px-3.5 py-2.5 text-sm text-ink transition-colors',
              'placeholder:text-ink-muted focus:border-brand-500 disabled:cursor-not-allowed disabled:opacity-60',
              'aria-invalid:border-danger',
            )}
          />
          <p
            id={`${descriptionId}-hint`}
            className={cn('mt-1.5 text-xs', errors.description ? 'text-danger' : 'text-ink-muted')}
          >
            {errors.description ??
              `${String(Array.from(description.trim()).length)}/${String(DESCRIPTION_MAX)} characters. Shown to customers.`}
          </p>
        </div>
        <p className="flex gap-2 rounded-xl bg-surface-sunken px-4 py-3 text-xs text-ink-muted">
          <Icon name="info" className="mt-0.5 size-4 shrink-0" />
          Dish photos will be added in a later phase.
        </p>
        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? <Spinner label="Saving" /> : null}
            {item ? 'Save changes' : 'Add dish'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function ArchiveDialog({
  item,
  archive,
  onClose,
  onDone,
}: {
  item: MenuItem;
  archive: boolean;
  onClose: () => void;
  onDone: (item: MenuItem) => void;
}) {
  const update = useUpdateMenuItem();
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog
      open
      onClose={onClose}
      title={archive ? `Archive ${item.name}?` : `Unarchive ${item.name}?`}
      description={
        archive
          ? 'The dish is removed from the customer menu. Past orders keep their history. You can unarchive it later.'
          : 'The dish comes back as a draft; put it on the menu again when it is ready.'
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
                { id: item.id, changes: { isArchived: archive } },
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
        <p role="alert" className={alertClasses}>
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}
