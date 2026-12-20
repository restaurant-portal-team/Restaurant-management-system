import { type SubmitEvent, useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Button } from '../components/ui/button';
import { Dialog } from '../components/ui/dialog';
import { FormField, TextInput } from '../components/ui/form-field';
import { Icon } from '../components/ui/icon';
import { Spinner } from '../components/ui/spinner';
import { ErrorState, Skeleton } from '../components/ui/states';
import type { Ingredient } from '../features/ingredients/ingredients-api';
import { BASE_SYMBOL, editableQuantity } from '../features/ingredients/quantity-input';
import { useIngredientsList } from '../features/ingredients/use-ingredients';
import type { MenuItem } from '../features/menu/menu-api';
import {
  MAX_RECIPE_LINES,
  parseRecipeQuantity,
  type Recipe,
  type RecipeLine,
  type SavedRecipe,
} from '../features/recipes/recipe-api';
import { useRecipe, useSaveRecipe } from '../features/recipes/use-recipe';
import { ApiError } from '../lib/api-client';

const MATCH_LIMIT = 8;
const alertClasses = 'rounded-xl border border-danger/30 bg-danger/8 px-4 py-3 text-sm text-danger';

interface DraftLine {
  ingredientId: string;
  name: string;
  unit: RecipeLine['unit'];
  quantity: string;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === null) return error.message;
    if (error.status === 401) return 'Your session has ended. Please sign in again.';
    if (error.status === 429) return 'Too many requests. Please wait a moment and try again.';
    if (error.message !== 'The request failed.') return error.message;
  }
  return 'The recipe could not be saved. Please try again.';
}

const fromRecipe = (recipe: Recipe): DraftLine[] =>
  recipe.lines.map((l) => ({
    ingredientId: l.ingredientId,
    name: l.name,
    unit: l.unit,
    quantity: editableQuantity(l.quantityPerDish),
  }));

/** Comparable form of a draft (canonical quantities where valid) to detect unsaved changes. */
const signature = (lines: DraftLine[]): string =>
  lines
    .map((l) => {
      const parsed = parseRecipeQuantity(l.quantity, l.unit);
      return `${l.ingredientId}=${parsed.ok ? parsed.value : l.quantity}`;
    })
    .sort()
    .join('|');

/**
 * F10 recipe editor for one dish (OWNER). Quantities are for ONE dish in each ingredient's own base unit. Saving
 * replaces the whole recipe atomically on the server (PUT). Recipes are never shown to customers.
 */
export function RecipeDialog({
  item,
  onClose,
  onSaved,
}: {
  item: MenuItem;
  onClose: () => void;
  onSaved: (result: SavedRecipe) => void;
}) {
  const recipe = useRecipe(item.id);
  const ingredients = useIngredientsList();
  const failed = recipe.isError || ingredients.isError;
  // Escape, the backdrop and the close button go through the editor's unsaved-changes guard once it is shown.
  const closeGuardRef = useRef<() => void>(onClose);

  return (
    <Dialog
      open
      onClose={() => {
        closeGuardRef.current();
      }}
      title={`Recipe: ${item.name}`}
      description="Quantities are for ONE dish, in each ingredient's own unit. Customers never see recipes."
    >
      {failed ? (
        <ErrorState
          title="The recipe could not be loaded"
          message={errorMessage(recipe.error ?? ingredients.error)}
          onRetry={() => {
            if (recipe.isError) void recipe.refetch();
            if (ingredients.isError) void ingredients.refetch();
          }}
        />
      ) : recipe.data === undefined || ingredients.data === undefined ? (
        <div className="space-y-3" aria-busy="true">
          <span className="sr-only">Loading recipe</span>
          <Skeleton className="h-11" />
          <Skeleton className="h-11" />
          <Skeleton className="h-24" />
        </div>
      ) : (
        <RecipeEditor
          item={item}
          recipe={recipe.data}
          ingredients={ingredients.data}
          onClose={onClose}
          onSaved={onSaved}
          closeGuardRef={closeGuardRef}
        />
      )}
    </Dialog>
  );
}

function RecipeEditor({
  item,
  recipe,
  ingredients,
  onClose,
  onSaved,
  closeGuardRef,
}: {
  item: MenuItem;
  recipe: Recipe;
  ingredients: Ingredient[];
  onClose: () => void;
  onSaved: (result: SavedRecipe) => void;
  closeGuardRef: { current: () => void };
}) {
  const save = useSaveRecipe();
  const [initial] = useState(() => fromRecipe(recipe));
  const [lines, setLines] = useState<DraftLine[]>(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // Set when a line is removed: its focused Remove button disappears, so focus moves to the ingredient search.
  const focusSearchRef = useRef(false);
  const searchBoxRef = useRef<HTMLDivElement>(null);
  const matchesId = useId();
  const busy = save.isPending;
  const dirty = signature(lines) !== signature(initial);

  const active = ingredients.filter((i) => !i.isArchived);
  const used = new Set(lines.map((l) => l.ingredientId));
  const query = search.trim().toLowerCase();
  const matches = active
    .filter((i) => !used.has(i.id) && (!query || i.name.toLowerCase().includes(query)))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MATCH_LIMIT);
  const full = lines.length >= MAX_RECIPE_LINES;

  function add(ingredient: Ingredient) {
    if (full || used.has(ingredient.id)) return;
    setLines((current) => [
      ...current,
      { ingredientId: ingredient.id, name: ingredient.name, unit: ingredient.unit, quantity: '' },
    ]);
    setSearch('');
    setConfirmDiscard(false);
  }

  function remove(ingredientId: string) {
    setLines((current) => current.filter((l) => l.ingredientId !== ingredientId));
    focusSearchRef.current = true;
    setErrors((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== ingredientId)));
    setConfirmDiscard(false);
  }

  function requestClose() {
    if (busy) return;
    if (dirty && !confirmDiscard) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }
  useEffect(() => {
    closeGuardRef.current = requestClose;
  });
  useEffect(() => {
    if (!focusSearchRef.current) return;
    focusSearchRef.current = false;
    searchBoxRef.current?.querySelector('input')?.focus();
  });

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const next: Record<string, string> = {};
    const payload = lines.map((l) => {
      const parsed = parseRecipeQuantity(l.quantity, l.unit);
      if (!parsed.ok) next[l.ingredientId] = parsed.error;
      return { ingredientId: l.ingredientId, quantityPerDish: parsed.ok ? parsed.value : '' };
    });
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    if (!dirty) {
      onClose();
      return;
    }
    setFormError(null);
    save.mutate(
      { menuItemId: item.id, lines: payload },
      {
        onSuccess: onSaved,
        onError: (error) => {
          setFormError(errorMessage(error));
        },
      },
    );
  }

  return (
    <form noValidate onSubmit={handleSubmit} className="space-y-5">
      {formError ? (
        <p role="alert" className={alertClasses}>
          {formError}
        </p>
      ) : null}

      {lines.length === 0 ? (
        <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-sm text-ink-muted">
          No ingredients in this recipe yet. Add them below.
        </p>
      ) : (
        <ul aria-label="Recipe ingredients" className="space-y-3">
          {lines.map((l) => (
            <li key={l.ingredientId} className="flex items-start gap-2 motion-safe:animate-fade-up">
              <FormField
                className="flex-1"
                label={`${l.name} (${BASE_SYMBOL[l.unit]})`}
                error={errors[l.ingredientId]}
                required
              >
                <TextInput
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder={l.unit === 'PCS' ? 'e.g. 2' : 'e.g. 150'}
                  value={l.quantity}
                  disabled={busy}
                  onChange={(e) => {
                    const value = e.target.value;
                    setLines((current) =>
                      current.map((x) => (x.ingredientId === l.ingredientId ? { ...x, quantity: value } : x)),
                    );
                    setConfirmDiscard(false);
                  }}
                />
              </FormField>
              <Button
                variant="ghost"
                className="mt-6 h-11"
                aria-label={`Remove ${l.name}`}
                disabled={busy}
                onClick={() => {
                  remove(l.ingredientId);
                }}
              >
                <Icon name="close" className="size-4" />
              </Button>
            </li>
          ))}
        </ul>
      )}

      {active.length === 0 ? (
        <p className="rounded-xl border border-line bg-surface-sunken px-4 py-3 text-sm">
          No ingredients yet. Create them first in{' '}
          <Link
            className="font-medium text-brand-700 underline-offset-2 dark:text-brand-300 hover:underline"
            to="/owner/inventory/ingredients"
          >
            Inventory → Ingredients
          </Link>
          .
        </p>
      ) : full ? (
        <p className="text-sm text-ink-muted">A recipe can have at most {String(MAX_RECIPE_LINES)} ingredients.</p>
      ) : (
        <div ref={searchBoxRef} className="space-y-2">
          <FormField label="Find an ingredient" hint="Pick an ingredient to add it to the recipe.">
            <TextInput
              type="search"
              autoComplete="off"
              value={search}
              disabled={busy}
              aria-controls={matchesId}
              onChange={(e) => {
                setSearch(e.target.value);
              }}
            />
          </FormField>
          <ul id={matchesId} aria-label="Matching ingredients" className="flex flex-wrap gap-2">
            {matches.length === 0 ? (
              <li className="text-sm text-ink-muted">No matching ingredients.</li>
            ) : (
              matches.map((i) => (
                <li key={i.id}>
                  <Button
                    variant="secondary"
                    className="h-11"
                    aria-label={`Add ${i.name}`}
                    disabled={busy}
                    onClick={() => {
                      add(i);
                    }}
                  >
                    <Icon name="plus" className="size-4" />
                    {i.name}
                    <span className="text-ink-muted">({BASE_SYMBOL[i.unit]})</span>
                  </Button>
                </li>
              ))
            )}
          </ul>
        </div>
      )}

      {lines.length === 0 && item.isAvailable && recipe.lines.length > 0 ? (
        <p role="note" className="rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm">
          Saving an empty recipe will take {item.name} off the menu.
        </p>
      ) : null}

      {confirmDiscard ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-line px-4 py-3 text-sm">
          <span className="flex-1">Discard your unsaved recipe changes?</span>
          <Button
            variant="ghost"
            className="h-11"
            onClick={() => {
              setConfirmDiscard(false);
            }}
          >
            Keep editing
          </Button>
          <Button className="h-11" onClick={onClose}>
            Discard
          </Button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-3 border-t border-line pt-4">
        <span className="mr-auto text-sm text-ink-muted" aria-live="polite">
          {String(lines.length)} of {String(MAX_RECIPE_LINES)} ingredients
        </span>
        <Button variant="ghost" disabled={busy} onClick={requestClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy}>
          {busy ? <Spinner label="Saving" /> : null}
          {busy ? 'Saving…' : 'Save recipe'}
        </Button>
      </div>
    </form>
  );
}
