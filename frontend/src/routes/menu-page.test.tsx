import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COOK, mockApi, OWNER, signedInAs } from '../test/mock-api';
import { renderRoute } from '../test/render-route';

const at = '2026-12-17T09:00:00.000Z';
const category = (overrides: Record<string, unknown> = {}) => ({
  id: 'c-1',
  name: 'Pizza',
  sortOrder: 0,
  isActive: true,
  itemCount: 2,
  availableCount: 1,
  createdAt: at,
  updatedAt: at,
  ...overrides,
});
const item = (overrides: Record<string, unknown> = {}) => ({
  id: 'm-1',
  categoryId: 'c-1',
  categoryName: 'Pizza',
  name: 'Chicken Pizza',
  description: 'Cheesy',
  price: '1200.00',
  isAvailable: true,
  isArchived: false,
  hasRecipe: true,
  status: 'available',
  createdAt: at,
  updatedAt: at,
  ...overrides,
});
const DRAFT = item({
  id: 'm-2',
  name: 'Veg Pizza',
  description: null,
  price: '950.50',
  isAvailable: false,
  hasRecipe: false,
  status: 'draft',
});
const ARCHIVED = item({
  id: 'm-3',
  name: 'Old Pizza',
  price: '800.00',
  isAvailable: false,
  isArchived: true,
  status: 'archived',
});
const DRINKS = category({ id: 'c-2', name: 'Drinks', sortOrder: 1, isActive: false, itemCount: 0, availableCount: 0 });

const lists = (categories: unknown[], items: unknown[]) => ({
  'GET /menu/categories': () => ({ status: 200, body: { categories } }),
  'GET /menu-items': () => ({ status: 200, body: { items } }),
});
const bodyOf = (init: RequestInit | undefined): unknown => JSON.parse((init?.body as string | undefined) ?? 'null');

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Menu Management page (F09)', () => {
  it('lists categories and dishes with rupee prices, statuses, filters and search', async () => {
    mockApi({ ...signedInAs(OWNER), ...lists([category(), DRINKS], [item(), DRAFT, ARCHIVED]) });
    renderRoute('/owner/menu');
    expect(await screen.findByRole('heading', { level: 1, name: 'Menu Management' })).toBeInTheDocument();
    const table = await screen.findByRole('table', { name: 'Dishes' });
    expect(within(table).getByText('Rs 1,200')).toBeInTheDocument();
    expect(within(table).getByText('Rs 950.50')).toBeInTheDocument();
    expect(within(table).getByText('Recipe needed')).toBeInTheDocument();
    expect(screen.getByText('Inactive')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Draft/ }));
    expect(within(table).queryByText('Chicken Pizza')).not.toBeInTheDocument();
    expect(within(table).getByText('Veg Pizza')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^All/ }));
    fireEvent.change(screen.getByLabelText('Search dishes'), { target: { value: '  OLD ' } });
    expect(within(table).getByText('Old Pizza')).toBeInTheDocument();
    expect(within(table).queryByText('Veg Pizza')).not.toBeInTheDocument();
  });

  it('shows empty states and disables "Add dish" until a category exists', async () => {
    mockApi({ ...signedInAs(OWNER), ...lists([], []) });
    renderRoute('/owner/menu');
    expect(await screen.findByRole('heading', { name: 'No categories yet' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'No dishes yet' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add dish' })).toBeDisabled();
  });

  it('shows a retryable error state', async () => {
    let calls = 0;
    mockApi({
      ...signedInAs(OWNER),
      'GET /menu/categories': () => ({ status: 200, body: { categories: [] } }),
      'GET /menu-items': () => {
        calls += 1;
        return calls === 1
          ? { status: 500, body: { message: 'Internal server error' } }
          : { status: 200, body: { items: [] } };
      },
    });
    renderRoute('/owner/menu');
    expect(await screen.findByText('Dishes could not be loaded')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'No dishes yet' })).toBeInTheDocument();
  });

  it('adds a dish with an exact price; invalid prices never reach the API', async () => {
    let posted: unknown;
    const fetchMock = mockApi({
      ...signedInAs(OWNER),
      ...lists([category()], []),
      'POST /menu-items': (init) => {
        posted = bodyOf(init);
        return { status: 201, body: { item: item({ ...DRAFT, id: 'm-9', name: 'Fajita Pizza', price: '1450.50' }) } };
      },
    });
    renderRoute('/owner/menu');
    await screen.findByRole('button', { name: 'Edit category Pizza' });
    fireEvent.click(screen.getByRole('button', { name: 'Add dish' }));
    const form = screen.getByRole('dialog', { name: 'Add dish' });
    fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: '  Fajita   Pizza ' } });
    fireEvent.change(within(form).getByLabelText(/^Price/), { target: { value: '1450.555' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add dish' }));
    expect(await within(form).findByText(/at most 2 decimal places/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);

    fireEvent.change(within(form).getByLabelText(/^Price/), { target: { value: '1,450.5' } });
    expect(within(form).getByText('Customers will see Rs 1,450.50.')).toBeInTheDocument();
    fireEvent.change(within(form).getByLabelText(/^Description/), { target: { value: '  Spicy  ' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add dish' }));
    expect(await screen.findByText(/was added as a draft/)).toBeInTheDocument();
    expect(posted).toEqual({ name: 'Fajita Pizza', categoryId: 'c-1', price: '1450.50', description: 'Spicy' });
  });

  it('adds a category and shows the duplicate-name message from the server', async () => {
    mockApi({
      ...signedInAs(OWNER),
      ...lists([category()], []),
      'POST /menu/categories': () => ({ status: 409, body: { message: 'A category with this name already exists.' } }),
    });
    renderRoute('/owner/menu');
    fireEvent.click(await screen.findByRole('button', { name: 'Add category' }));
    const form = screen.getByRole('dialog', { name: 'Add category' });
    fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: 'pizza' } });
    fireEvent.change(within(form).getByLabelText(/^Display order/), { target: { value: '1000' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add category' }));
    expect(await within(form).findByText('Use a whole number from 0 to 999.')).toBeInTheDocument();
    fireEvent.change(within(form).getByLabelText(/^Display order/), { target: { value: '' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add category' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('already exists');
  });

  it('D1: the on-menu switch is disabled without a recipe; with a recipe it toggles via PATCH', async () => {
    let patched: unknown;
    mockApi({
      ...signedInAs(OWNER),
      ...lists([category()], [item(), DRAFT]),
      'PATCH /menu-items/m-1': (init) => {
        patched = bodyOf(init);
        return { status: 200, body: { item: item({ isAvailable: false, status: 'draft' }) } };
      },
    });
    renderRoute('/owner/menu');
    const draftSwitch = await screen.findByRole('switch', { name: 'Show Veg Pizza on the menu' });
    expect(draftSwitch).toBeDisabled();
    expect(draftSwitch).toHaveAccessibleDescription(/Add a recipe first/);
    const live = screen.getByRole('switch', { name: 'Show Chicken Pizza on the menu' });
    expect(live).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(live);
    expect(await screen.findByText('Chicken Pizza was taken off the menu.')).toBeInTheDocument();
    expect(patched).toEqual({ isAvailable: false });
  });

  it('edits only changed fields and archives after confirmation', async () => {
    const patches: unknown[] = [];
    mockApi({
      ...signedInAs(OWNER),
      ...lists([category()], [item()]),
      'PATCH /menu-items/m-1': (init) => {
        patches.push(bodyOf(init));
        return { status: 200, body: { item: item({ price: '1300.00' }) } };
      },
    });
    renderRoute('/owner/menu');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Chicken Pizza' }));
    const form = screen.getByRole('dialog', { name: 'Edit Chicken Pizza' });
    expect(within(form).getByLabelText(/^Price/)).toHaveValue('1200');
    fireEvent.change(within(form).getByLabelText(/^Price/), { target: { value: '1300' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Chicken Pizza was saved.')).toBeInTheDocument();
    expect(patches[0]).toEqual({ price: '1300.00' });

    fireEvent.click(screen.getByRole('button', { name: 'Archive Chicken Pizza' }));
    const confirm = screen.getByRole('dialog', { name: 'Archive Chicken Pizza?' });
    expect(confirm).toHaveAccessibleDescription(/removed from the customer menu/);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Archive' }));
    await waitFor(() => {
      expect(patches[1]).toEqual({ isArchived: true });
    });
  });

  it('deactivates a category', async () => {
    let patched: unknown;
    mockApi({
      ...signedInAs(OWNER),
      ...lists([category()], []),
      'PATCH /menu/categories/c-1': (init) => {
        patched = bodyOf(init);
        return { status: 200, body: { category: category({ isActive: false }) } };
      },
    });
    renderRoute('/owner/menu');
    fireEvent.click(await screen.findByRole('button', { name: 'Deactivate category Pizza' }));
    expect(await screen.findByText(/hidden from customers/)).toBeInTheDocument();
    expect(patched).toEqual({ isActive: false });
  });

  it('rejects a malformed server response', async () => {
    mockApi({ ...signedInAs(OWNER), ...lists([category()], [item({ price: 1200 })]) });
    renderRoute('/owner/menu');
    expect(await screen.findByText('Dishes could not be loaded')).toBeInTheDocument();
  });

  it('kitchen staff cannot open the owner menu page', async () => {
    mockApi({ ...signedInAs(COOK), ...lists([], []) });
    renderRoute('/owner/menu');
    expect(await screen.findByRole('heading', { level: 1 })).not.toHaveTextContent('Menu Management');
  });
});
