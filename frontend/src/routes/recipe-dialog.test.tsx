import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockApi, OWNER, signedInAs } from '../test/mock-api';
import { renderRoute } from '../test/render-route';

const at = '2026-12-20T09:00:00.000Z';
const category = {
  id: 'c-1',
  name: 'Pizza',
  sortOrder: 0,
  isActive: true,
  itemCount: 1,
  availableCount: 1,
  createdAt: at,
  updatedAt: at,
};
const dish = (overrides: Record<string, unknown> = {}) => ({
  id: 'm-1',
  categoryId: 'c-1',
  categoryName: 'Pizza',
  name: 'Chicken Pizza',
  description: null,
  price: '1200.00',
  isAvailable: false,
  isArchived: false,
  hasRecipe: true,
  status: 'draft',
  createdAt: at,
  updatedAt: at,
  ...overrides,
});
const ingredient = (id: string, name: string, unit: string, isArchived = false) => ({
  id,
  name,
  unit,
  stockQuantity: '1000.000',
  minimumStock: '0.000',
  stockStatus: 'HEALTHY',
  isArchived,
  unitLocked: false,
  createdAt: at,
  updatedAt: at,
});
const INGREDIENTS = [
  ingredient('i-cheese', 'Cheese', 'G'),
  ingredient('i-flour', 'Flour', 'G'),
  ingredient('i-eggs', 'Eggs', 'PCS'),
  ingredient('i-old', 'Old sauce', 'ML', true),
];
const CHEESE_LINE = { ingredientId: 'i-cheese', name: 'Cheese', unit: 'G', quantityPerDish: '150.000' };
const bodyOf = (init: RequestInit | undefined): unknown => JSON.parse((init?.body as string | undefined) ?? 'null');

function api(options: {
  item?: Record<string, unknown>;
  lines?: unknown[];
  ingredients?: unknown[];
  put?: (init: RequestInit | undefined) => { status: number; body?: unknown };
}) {
  return mockApi({
    ...signedInAs(OWNER),
    'GET /menu/categories': () => ({ status: 200, body: { categories: [category] } }),
    'GET /menu-items': () => ({ status: 200, body: { items: [dish(options.item)] } }),
    'GET /menu-items/m-1/recipe': () => ({
      status: 200,
      body: { recipe: { menuItemId: 'm-1', lines: options.lines ?? [CHEESE_LINE] } },
    }),
    'GET /ingredients': () => ({ status: 200, body: { ingredients: options.ingredients ?? INGREDIENTS } }),
    ...(options.put ? { 'PUT /menu-items/m-1/recipe': options.put } : {}),
  });
}

async function openRecipe() {
  renderRoute('/owner/menu');
  fireEvent.click(await screen.findByRole('button', { name: 'Recipe for Chicken Pizza' }));
  const dialog = screen.getByRole('dialog', { name: 'Recipe: Chicken Pizza' });
  await within(dialog)
    .findByRole('list', { name: 'Recipe ingredients' })
    .catch(() => undefined);
  return dialog;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Recipe editor (F10)', () => {
  it('shows the current recipe, adds and edits lines, and PUTs canonical quantities', async () => {
    let sent: unknown;
    api({
      put: (init) => {
        sent = bodyOf(init);
        return { status: 200, body: { recipe: { menuItemId: 'm-1', lines: [] }, item: dish(), takenOffMenu: false } };
      },
    });
    const dialog = await openRecipe();
    expect(await within(dialog).findByLabelText(/^Cheese \(g\)/)).toHaveValue('150');
    const matches = within(dialog).getByRole('list', { name: 'Matching ingredients' });
    expect(within(matches).queryByRole('button', { name: 'Add Cheese' })).not.toBeInTheDocument();
    expect(within(matches).queryByRole('button', { name: 'Add Old sauce' })).not.toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText(/^Find an ingredient/), { target: { value: 'egg' } });
    fireEvent.click(within(matches).getByRole('button', { name: 'Add Eggs' }));
    fireEvent.change(within(dialog).getByLabelText(/^Eggs \(pcs\)/), { target: { value: '2' } });
    fireEvent.change(within(dialog).getByLabelText(/^Cheese \(g\)/), { target: { value: '1,200.5' } });
    expect(within(dialog).getByText('2 of 30 ingredients')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save recipe' }));

    expect(await screen.findByText('Recipe for Chicken Pizza was saved.')).toBeInTheDocument();
    expect(sent).toEqual({
      lines: [
        { ingredientId: 'i-cheese', quantityPerDish: '1200.500' },
        { ingredientId: 'i-eggs', quantityPerDish: '2.000' },
      ],
    });
  });

  it('blocks invalid quantities client-side (PCS fraction, empty) without calling the API', async () => {
    const fetchMock = api({ lines: [] });
    const dialog = await openRecipe();
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Add Eggs' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Flour' }));
    fireEvent.change(within(dialog).getByLabelText(/^Eggs \(pcs\)/), { target: { value: '1.5' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save recipe' }));
    expect(await within(dialog).findByText('Pieces must be a whole number.')).toBeInTheDocument();
    expect(within(dialog).getByText('Enter a quantity.')).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/^Eggs \(pcs\)/)).toHaveAttribute('aria-invalid', 'true');
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it('D3: warns before emptying the recipe of a dish on the menu and reports that it was taken off', async () => {
    api({
      item: { isAvailable: true, status: 'available' },
      put: () => ({
        status: 200,
        body: { recipe: { menuItemId: 'm-1', lines: [] }, item: dish(), takenOffMenu: true },
      }),
    });
    const dialog = await openRecipe();
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Remove Cheese' }));
    expect(within(dialog).getByLabelText(/^Find an ingredient/)).toHaveFocus();
    expect(within(dialog).getByRole('note')).toHaveTextContent(
      'Saving an empty recipe will take Chicken Pizza off the menu.',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save recipe' }));
    expect(
      await screen.findByText('The recipe for Chicken Pizza is empty, so the dish was taken off the menu.'),
    ).toBeInTheDocument();
  });

  it('shows the server message on 409 and keeps the dialog open', async () => {
    api({
      put: () => ({
        status: 409,
        body: { message: 'Archived ingredients cannot be used in a recipe. Unarchive them first.' },
      }),
    });
    const dialog = await openRecipe();
    fireEvent.change(await within(dialog).findByLabelText(/^Cheese \(g\)/), { target: { value: '160' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save recipe' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Archived ingredients cannot be used');
  });

  it('asks before discarding unsaved changes; an unchanged save sends nothing', async () => {
    const fetchMock = api({});
    const dialog = await openRecipe();
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Save recipe' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Recipe: Chicken Pizza' })).not.toBeInTheDocument();
    });
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);

    const again = await openRecipe();
    fireEvent.change(await within(again).findByLabelText(/^Cheese \(g\)/), { target: { value: '99' } });
    fireEvent.click(within(again).getByRole('button', { name: 'Cancel' }));
    expect(within(again).getByText('Discard your unsaved recipe changes?')).toBeInTheDocument();
    fireEvent.click(within(again).getByRole('button', { name: 'Keep editing' }));
    expect(within(again).getByLabelText(/^Cheese \(g\)/)).toHaveValue('99');
    fireEvent.click(within(again).getByRole('button', { name: 'Close' }));
    fireEvent.click(within(again).getByRole('button', { name: 'Discard' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Recipe: Chicken Pizza' })).not.toBeInTheDocument();
    });
  });

  it('points to Inventory when there are no ingredients yet', async () => {
    api({ lines: [], ingredients: [] });
    const dialog = await openRecipe();
    const link = await within(dialog).findByRole('link', { name: 'Inventory → Ingredients' });
    expect(link).toHaveAttribute('href', '/owner/inventory/ingredients');
  });

  it('shows a retryable error when the recipe cannot be loaded and rejects malformed responses', async () => {
    let calls = 0;
    mockApi({
      ...signedInAs(OWNER),
      'GET /menu/categories': () => ({ status: 200, body: { categories: [category] } }),
      'GET /menu-items': () => ({ status: 200, body: { items: [dish()] } }),
      'GET /ingredients': () => ({ status: 200, body: { ingredients: INGREDIENTS } }),
      'GET /menu-items/m-1/recipe': () => {
        calls += 1;
        return calls === 1
          ? { status: 200, body: { recipe: { menuItemId: 'm-1', lines: [{ ...CHEESE_LINE, quantityPerDish: 150 }] } } }
          : { status: 200, body: { recipe: { menuItemId: 'm-1', lines: [CHEESE_LINE] } } };
      },
    });
    const dialog = await openRecipe();
    expect(await within(dialog).findByText('The recipe could not be loaded')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
    expect(await within(dialog).findByLabelText(/^Cheese \(g\)/)).toHaveValue('150');
  });
});
