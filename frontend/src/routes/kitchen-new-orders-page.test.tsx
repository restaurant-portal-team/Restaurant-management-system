import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app/router';
import { KITCHEN_POLL_MS, waitingText } from '../features/kitchen/kitchen-api';
import { COOK, mockApi, OWNER, signedInAs } from '../test/mock-api';

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const order = (overrides: Record<string, unknown> = {}) => ({
  id: 'o-1',
  orderNumber: 331,
  status: 'PENDING',
  table: { number: 2, label: 'Window' },
  items: [
    { name: 'Chicken Pizza', quantity: 2, instructions: '<b>no onion</b>' },
    { name: 'Tea', quantity: 1, instructions: null },
  ],
  createdAt: minutesAgo(5),
  acceptedAt: null,
  readyAt: null,
  ...overrides,
});
const O1 = order();
const O2 = order({
  id: 'o-2',
  orderNumber: 332,
  table: { number: 5, label: null },
  items: [],
  createdAt: minutesAgo(20),
});

function renderPage(user: object = COOK, path = '/kitchen/new') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { queryClient, user };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('waitingText', () => {
  it('describes the wait in minutes and hours', () => {
    const now = Date.parse('2026-12-21T12:00:00Z');
    expect(waitingText('2026-12-21T11:59:30Z', now)).toBe('Just now');
    expect(waitingText('2026-12-21T11:48:00Z', now)).toBe('12 min');
    expect(waitingText('2026-12-21T11:00:00Z', now)).toBe('1 h');
    expect(waitingText('2026-12-21T10:55:00Z', now)).toBe('1 h 5 min');
    expect(KITCHEN_POLL_MS).toBe(10_000);
  });
});

describe('Kitchen New Orders page (F12)', () => {
  it('lists waiting orders with table, dishes and notes as plain text (no prices)', async () => {
    mockApi({ ...signedInAs(COOK), 'GET /kitchen/orders': () => ({ status: 200, body: { orders: [O1, O2] } }) });
    renderPage();
    const card = (await screen.findByRole('heading', { name: 'Order #331' })).closest('section');
    if (card === null) throw new Error('card missing');
    const scoped = within(card);
    expect(scoped.getByText('Table 2 · Window')).toBeInTheDocument();
    expect(scoped.getByText('Chicken Pizza')).toBeInTheDocument();
    expect(scoped.getByText('Note: <b>no onion</b>')).toBeInTheDocument();
    expect(card.querySelector('b')).toBeNull();
    expect(scoped.getByText(/waiting 5 min/)).toBeInTheDocument();
    expect(screen.getByText('Table 5')).toBeInTheDocument();
    expect(screen.getByText(/waiting 20 min/)).toHaveClass('text-danger');
    expect(document.body.textContent).not.toMatch(/Rs \d|[Pp]rice/);
    expect(screen.getByRole('button', { name: 'Accept order #331 and start preparing' })).toBeEnabled();
  });

  it('shows a friendly empty state', async () => {
    mockApi({ ...signedInAs(COOK), 'GET /kitchen/orders': () => ({ status: 200, body: { orders: [] } }) });
    renderPage();
    expect(await screen.findByText('No new orders')).toBeInTheDocument();
  });

  it('accepts an order: posts without a body, announces success, refreshes the list and keeps focus on the list', async () => {
    let accepted = false;
    const calls = mockApi({
      ...signedInAs(COOK),
      'GET /kitchen/orders': () => ({ status: 200, body: { orders: accepted ? [O2] : [O1, O2] } }),
      'POST /orders/o-1/start-preparing': () => {
        accepted = true;
        return {
          status: 200,
          body: { replayed: false, order: { ...O1, status: 'PREPARING', acceptedAt: minutesAgo(0) } },
        };
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Accept order #331 and start preparing' }));
    expect(await screen.findByText('Order #331 is now preparing.')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Order #331' })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('heading', { name: 'Order #332' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Waiting orders/ })).toHaveFocus();
    const post = calls.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(post?.[1]?.body).toBeUndefined();
  });

  it('insufficient stock: shows the server message and the order stays in the list', async () => {
    const message = 'Not enough stock to start order #331: Flour (need 2,401 g, have 500 g). Ask the owner to restock.';
    mockApi({
      ...signedInAs(COOK),
      'GET /kitchen/orders': () => ({ status: 200, body: { orders: [O1] } }),
      'POST /orders/o-1/start-preparing': () => ({ status: 409, body: { statusCode: 409, message } }),
    });
    renderPage();
    const button = await screen.findByRole('button', { name: 'Accept order #331 and start preparing' });
    button.focus();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    // Keyboard focus stays on the order's button after a failed accept (the button is never disabled).
    expect(screen.getByRole('button', { name: 'Accept order #331 and start preparing' })).toHaveFocus();
    expect(screen.getByRole('heading', { name: 'Order #331' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss message' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows an error state with retry when the queue cannot be loaded', async () => {
    let fail = true;
    mockApi({
      ...signedInAs(COOK),
      'GET /kitchen/orders': () =>
        fail
          ? { status: 500, body: { statusCode: 500, message: 'Internal server error' } }
          : { status: 200, body: { orders: [O1] } },
    });
    renderPage();
    expect(await screen.findByText('Orders could not be loaded')).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByRole('heading', { name: 'Order #331' })).toBeInTheDocument();
  });

  it('rejects a malformed server response instead of rendering it', async () => {
    mockApi({
      ...signedInAs(COOK),
      'GET /kitchen/orders': () => ({ status: 200, body: { orders: [{ ...O1, items: 'oops' }] } }),
    });
    renderPage();
    expect(await screen.findByText('Orders could not be loaded')).toBeInTheDocument();
  });

  it('the owner is not given the kitchen page (no kitchen API call)', async () => {
    const calls = mockApi({
      ...signedInAs(OWNER),
      'GET /kitchen/orders': () => ({ status: 200, body: { orders: [O1] } }),
    });
    renderPage(OWNER);
    await waitFor(() => {
      expect(calls).toHaveBeenCalled();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      calls.mock.calls.some(([url]) => (url instanceof Request ? url.url : url.toString()).includes('/kitchen/orders')),
    ).toBe(false);
    expect(screen.queryByRole('heading', { name: 'Order #331' })).not.toBeInTheDocument();
  });
});
