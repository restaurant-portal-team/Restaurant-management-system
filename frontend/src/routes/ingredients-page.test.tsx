import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockApi, OWNER, signedInAs } from '../test/mock-api';
import { renderRoute } from '../test/render-route';

const ingredient = (overrides: Record<string, unknown>) => ({
  id: 'i-1',
  name: 'Flour',
  unit: 'G',
  stockQuantity: '500.000',
  minimumStock: '1000.000',
  stockStatus: 'LOW_STOCK',
  isArchived: false,
  unitLocked: true,
  createdAt: '2026-12-07T09:00:00.000Z',
  updatedAt: '2026-12-07T09:00:00.000Z',
  ...overrides,
});
const FLOUR = ingredient({});
const EGGS = ingredient({
  id: 'i-2',
  name: 'Eggs',
  unit: 'PCS',
  stockQuantity: '0.000',
  minimumStock: '12.000',
  stockStatus: 'OUT_OF_STOCK',
  unitLocked: false,
});
const OIL = ingredient({
  id: 'i-3',
  name: 'Olive Oil',
  unit: 'ML',
  stockQuantity: '2000.000',
  minimumStock: '500.000',
  stockStatus: 'HEALTHY',
});
const OLD = ingredient({
  id: 'i-4',
  name: 'Old Spice',
  isArchived: true,
  stockStatus: 'HEALTHY',
  stockQuantity: '5.000',
  minimumStock: '0.000',
});

const listOf = (ingredients: unknown[]) => ({ 'GET /ingredients': () => ({ status: 200, body: { ingredients } }) });
const bodyOf = (init: RequestInit | undefined): unknown => JSON.parse((init?.body as string | undefined) ?? 'null');

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Ingredients page (F07)', () => {
  it('lists ingredients with formatted quantities, status badges, filters and search', async () => {
    mockApi({ ...signedInAs(OWNER), ...listOf([EGGS, FLOUR, OIL, OLD]) });
    renderRoute('/owner/inventory/ingredients');
    const table = await screen.findByRole('table', { name: 'Ingredients' });
    expect(screen.getByRole('heading', { level: 1, name: 'Ingredients' })).toBeInTheDocument();
    expect(within(table).getByText('1,000 g')).toBeInTheDocument();
    expect(within(table).getByText('Out of stock')).toBeInTheDocument();
    expect(within(table).getByText('Low stock')).toBeInTheDocument();
    expect(within(table).getByText('Healthy')).toBeInTheDocument();
    expect(within(table).getByText('Archived')).toBeInTheDocument();

    const filters = screen.getByRole('group', { name: 'Filter ingredients' });
    expect(within(filters).getByRole('button', { name: /^Low stock/ })).toHaveTextContent('1');
    fireEvent.click(within(filters).getByRole('button', { name: /^Archived/ }));
    expect(within(table).queryByText('Flour')).not.toBeInTheDocument();
    expect(within(table).getByText('Old Spice')).toBeInTheDocument();

    fireEvent.click(within(filters).getByRole('button', { name: /^All/ }));
    fireEvent.change(screen.getByLabelText('Search ingredients'), { target: { value: '  olive ' } });
    expect(within(table).getByText('Olive Oil')).toBeInTheDocument();
    expect(within(table).queryByText('Flour')).not.toBeInTheDocument();
  });

  it('shows empty and retryable error states, and rejects malformed responses', async () => {
    let calls = 0;
    mockApi({
      ...signedInAs(OWNER),
      'GET /ingredients': () => {
        calls += 1;
        if (calls === 1) return { status: 500, body: { message: 'Internal server error' } };
        return { status: 200, body: { ingredients: [] } };
      },
    });
    renderRoute('/owner/inventory/ingredients');
    expect(await screen.findByRole('alert')).toHaveTextContent('Ingredients could not be loaded');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'No ingredients yet' })).toBeInTheDocument();
  });

  it('rejects a response with a non-canonical quantity', async () => {
    mockApi({ ...signedInAs(OWNER), ...listOf([{ ...FLOUR, stockQuantity: '500' }]) });
    renderRoute('/owner/inventory/ingredients');
    expect(await screen.findByRole('alert')).toHaveTextContent('Unexpected response from the server.');
  });

  it('adds an ingredient converting kg to grams exactly; invalid input never reaches the API', async () => {
    let posted: unknown;
    const fetchMock = mockApi({
      ...signedInAs(OWNER),
      ...listOf([FLOUR]),
      'POST /ingredients': (init) => {
        posted = bodyOf(init);
        return {
          status: 201,
          body: {
            ingredient: ingredient({
              id: 'i-9',
              name: 'Mozzarella',
              stockQuantity: '2500.000',
              minimumStock: '500.000',
              stockStatus: 'HEALTHY',
            }),
          },
        };
      },
    });
    renderRoute('/owner/inventory/ingredients');
    fireEvent.click(await screen.findByRole('button', { name: 'Add ingredient' }));
    const form = screen.getByRole('dialog', { name: 'Add ingredient' });

    fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: '  Mozzarella   ' } });
    fireEvent.change(within(form).getByLabelText('Initial stock'), { target: { value: '-2' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add ingredient' }));
    expect(await within(form).findByText(/Enter a number/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);

    fireEvent.change(within(form).getByLabelText('Initial stock'), { target: { value: '2.5' } });
    fireEvent.change(within(form).getByLabelText('Initial stock unit'), { target: { value: 'kg' } });
    expect(within(form).getByText('Saved as 2,500 g.')).toBeInTheDocument();
    fireEvent.change(within(form).getByLabelText('Minimum stock'), { target: { value: '500' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add ingredient' }));

    expect(await screen.findByText('Mozzarella was added.')).toBeInTheDocument();
    expect(posted).toEqual({ name: 'Mozzarella', unit: 'G', initialStock: '2500', minimumStock: '500' });
  });

  it('enforces whole pieces for PCS on the client', async () => {
    const fetchMock = mockApi({ ...signedInAs(OWNER), ...listOf([FLOUR]) });
    renderRoute('/owner/inventory/ingredients');
    fireEvent.click(await screen.findByRole('button', { name: 'Add ingredient' }));
    const form = screen.getByRole('dialog', { name: 'Add ingredient' });
    fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: 'Eggs' } });
    fireEvent.change(within(form).getByLabelText('Unit'), { target: { value: 'PCS' } });
    fireEvent.change(within(form).getByLabelText('Initial stock'), { target: { value: '1.5' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add ingredient' }));
    expect(await within(form).findByText('Pieces must be a whole number.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('shows the duplicate-name message from the server', async () => {
    mockApi({
      ...signedInAs(OWNER),
      ...listOf([FLOUR]),
      'POST /ingredients': () => ({
        status: 409,
        body: { statusCode: 409, message: 'An ingredient with this name already exists.' },
      }),
    });
    renderRoute('/owner/inventory/ingredients');
    fireEvent.click(await screen.findByRole('button', { name: 'Add ingredient' }));
    const form = screen.getByRole('dialog', { name: 'Add ingredient' });
    fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: 'FLOUR' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add ingredient' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('An ingredient with this name already exists.');
  });

  it('edits only changed fields; the unit is locked when the ingredient has stock; stock is read-only', async () => {
    let patched: unknown;
    mockApi({
      ...signedInAs(OWNER),
      ...listOf([FLOUR]),
      'PATCH /ingredients/i-1': (init) => {
        patched = bodyOf(init);
        return { status: 200, body: { ingredient: { ...FLOUR, minimumStock: '400.000', stockStatus: 'HEALTHY' } } };
      },
    });
    renderRoute('/owner/inventory/ingredients');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Flour' }));
    const form = screen.getByRole('dialog', { name: 'Edit Flour' });
    expect(within(form).getByLabelText('Unit')).toBeDisabled();
    expect(within(form).getByLabelText('Unit')).toHaveAccessibleDescription(/unit is locked/);
    expect(within(form).getByText('500 g')).toBeInTheDocument();
    expect(within(form).queryByLabelText('Initial stock')).not.toBeInTheDocument();

    fireEvent.change(within(form).getByLabelText('Minimum stock'), { target: { value: '0.4' } });
    fireEvent.change(within(form).getByLabelText('Minimum stock unit'), { target: { value: 'kg' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Flour was updated.')).toBeInTheDocument();
    expect(patched).toEqual({ minimumStock: '400' });
  });

  it('allows a unit change for an unused ingredient', async () => {
    let patched: unknown;
    mockApi({
      ...signedInAs(OWNER),
      ...listOf([EGGS]),
      'PATCH /ingredients/i-2': (init) => {
        patched = bodyOf(init);
        return { status: 200, body: { ingredient: { ...EGGS, unit: 'G' } } };
      },
    });
    renderRoute('/owner/inventory/ingredients');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Eggs' }));
    const form = screen.getByRole('dialog', { name: 'Edit Eggs' });
    expect(within(form).getByLabelText('Unit')).toBeEnabled();
    fireEvent.change(within(form).getByLabelText('Unit'), { target: { value: 'G' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(patched).toEqual({ unit: 'G' });
    });
  });

  it('archives after confirmation and shows the server reason when blocked by a recipe', async () => {
    mockApi({
      ...signedInAs(OWNER),
      ...listOf([FLOUR]),
      'PATCH /ingredients/i-1': () => ({
        status: 409,
        body: { message: 'This ingredient is used in a recipe. Remove it from every recipe before archiving.' },
      }),
    });
    renderRoute('/owner/inventory/ingredients');
    fireEvent.click(await screen.findByRole('button', { name: 'Archive Flour' }));
    const confirm = screen.getByRole('dialog', { name: 'Archive Flour?' });
    expect(confirm).toHaveAccessibleDescription(/cannot be added to recipes/);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Archive' }));
    expect(await within(confirm).findByRole('alert')).toHaveTextContent('used in a recipe');
  });

  it('sends the user to sign in when the session has ended (401)', async () => {
    let signedIn = true;
    mockApi({
      'GET /auth/me': () => (signedIn ? { status: 200, body: OWNER } : { status: 401, body: { statusCode: 401 } }),
      'GET /ingredients': () => {
        signedIn = false;
        return { status: 401, body: { statusCode: 401, message: 'Authentication required.' } };
      },
    });
    renderRoute('/owner/inventory/ingredients');
    expect(await screen.findByRole('heading', { level: 1, name: 'Sign in' })).toBeInTheDocument();
  });
});
