import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app/router';
import { COOK, mockApi, OWNER, signedInAs } from '../test/mock-api';

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const order = (overrides: Record<string, unknown> = {}) => ({
  id: 'o-1',
  orderNumber: 331,
  status: 'PREPARING',
  table: { number: 2, label: 'Window' },
  items: [{ name: 'Chicken Pizza', quantity: 2, instructions: '<b>no onion</b>' }],
  createdAt: minutesAgo(30),
  acceptedAt: minutesAgo(12),
  readyAt: null,
  ...overrides,
});
const P1 = order();
const P2 = order({ id: 'o-2', orderNumber: 332, table: { number: 5, label: null }, acceptedAt: minutesAgo(4) });
const R1 = order({ status: 'READY', readyAt: minutesAgo(3) });

function renderPage(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={createMemoryRouter(routes, { initialEntries: [path] })} />
    </QueryClientProvider>,
  );
}
const urls = (calls: ReturnType<typeof mockApi>) =>
  calls.mock.calls.map(([url]) => (url instanceof Request ? url.url : url.toString()));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Kitchen Preparing Orders page (F13)', () => {
  it('requests PREPARING orders and shows cooking time, dishes and plain-text notes', async () => {
    const calls = mockApi({
      ...signedInAs(COOK),
      'GET /kitchen/orders': () => ({ status: 200, body: { orders: [P1, P2] } }),
    });
    renderPage('/kitchen/preparing');
    const card = await screen.findByRole('region', { name: 'Order #331' });
    expect(within(card).getByText(/cooking 12 min/)).toBeInTheDocument();
    expect(within(card).getByText('Table 2 · Window')).toBeInTheDocument();
    expect(within(card).getByText('Note: <b>no onion</b>')).toBeInTheDocument();
    expect(card.querySelector('b')).toBeNull();
    expect(urls(calls).some((url) => url.endsWith('/kitchen/orders?status=PREPARING'))).toBe(true);
  });

  it('mark ready: posts without a body, announces it, removes the card and focuses the list', async () => {
    let done = false;
    const calls = mockApi({
      ...signedInAs(COOK),
      'GET /kitchen/orders': () => ({ status: 200, body: { orders: done ? [P2] : [P1, P2] } }),
      'POST /orders/o-1/mark-ready': () => {
        done = true;
        return { status: 200, body: { replayed: false, order: R1 } };
      },
    });
    renderPage('/kitchen/preparing');
    fireEvent.click(await screen.findByRole('button', { name: 'Mark order #331 ready' }));
    expect(await screen.findByText('Order #331 is ready to serve.')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Order #331' })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('heading', { name: 'Order #332' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Preparing orders (1)' })).toHaveFocus();
    const posts = calls.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.[1]?.body).toBeUndefined();
  });

  it('409 from another cook: shows the server message and keeps focus on the button', async () => {
    const message = 'Order #331 was already marked ready.';
    mockApi({
      ...signedInAs(COOK),
      'GET /kitchen/orders': () => ({ status: 200, body: { orders: [P1] } }),
      'POST /orders/o-1/mark-ready': () => ({ status: 409, body: { statusCode: 409, message } }),
    });
    renderPage('/kitchen/preparing');
    const button = await screen.findByRole('button', { name: 'Mark order #331 ready' });
    button.focus();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByRole('button', { name: 'Mark order #331 ready' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss message' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows empty and error states', async () => {
    let fail = true;
    mockApi({
      ...signedInAs(COOK),
      'GET /kitchen/orders': () =>
        fail
          ? { status: 500, body: { statusCode: 500, message: 'Internal server error' } }
          : { status: 200, body: { orders: [] } },
    });
    renderPage('/kitchen/preparing');
    expect(await screen.findByText('Orders could not be loaded')).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByText('Nothing is cooking')).toBeInTheDocument();
  });
});

describe('Kitchen Ready Orders page (F13)', () => {
  it('requests READY orders and is read-only', async () => {
    const calls = mockApi({
      ...signedInAs(COOK),
      'GET /kitchen/orders': () => ({ status: 200, body: { orders: [R1] } }),
    });
    renderPage('/kitchen/ready');
    const card = await screen.findByRole('region', { name: 'Order #331' });
    expect(within(card).getByText('Ready')).toBeInTheDocument();
    expect(within(card).getByText(/waiting 3 min/)).toBeInTheDocument();
    expect(within(card).queryByRole('button')).not.toBeInTheDocument();
    expect(urls(calls).some((url) => url.endsWith('/kitchen/orders?status=READY'))).toBe(true);
  });

  it('says "just now" for an order that became ready less than a minute ago', async () => {
    const fresh = order({ status: 'READY', readyAt: minutesAgo(0) });
    mockApi({ ...signedInAs(COOK), 'GET /kitchen/orders': () => ({ status: 200, body: { orders: [fresh] } }) });
    renderPage('/kitchen/ready');
    expect(await screen.findByText('just now')).toBeInTheDocument();
    expect(screen.queryByText(/waiting just now/i)).not.toBeInTheDocument();
  });

  it('shows an empty state', async () => {
    mockApi({ ...signedInAs(COOK), 'GET /kitchen/orders': () => ({ status: 200, body: { orders: [] } }) });
    renderPage('/kitchen/ready');
    expect(await screen.findByText('No orders are ready')).toBeInTheDocument();
  });

  it.each(['/kitchen/preparing', '/kitchen/ready'])('the owner is not given %s (no kitchen API call)', async (path) => {
    const calls = mockApi({ ...signedInAs(OWNER) });
    renderPage(path);
    await waitFor(() => {
      expect(calls).toHaveBeenCalled();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(urls(calls).some((url) => url.includes('/kitchen/orders'))).toBe(false);
  });
});
