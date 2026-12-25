import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app/router';
import { cart } from '../features/orders/cart-store';
import { TRACKED_KEY, trackedOrders } from '../features/orders/tracked-orders';
import { ORDERS_POLL_MS } from '../features/orders/use-order-views';
import { COOK, mockApi, OWNER, signedInAs } from '../test/mock-api';

const WAITER = { id: 'u-waiter', fullName: 'Sana Ali', email: 'waiter@example.com', role: 'WAITER' } as const;
const NOTE = '<img src=x onerror=alert(1)>';
const TOKEN_A = 'A'.repeat(43);
const TOKEN_B = 'B'.repeat(43);
// The page clock is read at mount, a few milliseconds before a fixture is built (lazy route chunks, MP6), so each
// fixture carries a 1 s margin: whole-minute ages render exactly whether the page floors or rounds.
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000 - 1_000).toISOString();
type Fetch = ReturnType<typeof mockApi>;
const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : input.toString());
const orderCalls = (calls: Fetch) =>
  calls.mock.calls.map(([url]) => urlOf(url)).filter((url) => url.includes('/orders'));
const page = (orders: object[], nextCursor: string | null = null) => ({ status: 200, body: { orders, nextCursor } });

const staffOrder = (n: number, status: string, extra: object = {}) => ({
  id: `o-${String(n)}`,
  orderNumber: n,
  status,
  table: { number: n % 10, label: null },
  items: [{ name: 'Pizza', quantity: 2, instructions: NOTE }],
  createdAt: ago(30),
  acceptedAt: status === 'PENDING' ? null : ago(20),
  readyAt: status === 'READY' || status === 'SERVED' ? ago(4) : null,
  servedAt: status === 'SERVED' ? ago(2) : null,
  cancelledAt: status === 'CANCELLED' ? ago(2) : null,
  ...extra,
});
const ownerOrder = (n: number, extra: object = {}) => ({
  id: `o-${String(n)}`,
  orderNumber: n,
  status: 'SERVED',
  paymentStatus: 'UNPAID',
  table: { number: 2, label: 'Window' },
  itemCount: 2,
  subtotal: '2401.00',
  createdAt: ago(30),
  ...extra,
});
const myOrder = (n: number, status: string) => ({
  orderNumber: n,
  status,
  table: { number: 2, label: null },
  items: [{ name: 'Pizza', unitPrice: '1200.50', quantity: 2, instructions: NOTE, lineTotal: '2401.00' }],
  subtotal: '2401.00',
  createdAt: ago(5),
});

function open(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={createMemoryRouter(routes, { initialEntries: [path] })} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  trackedOrders.refresh();
  cart.reload();
});
afterEach(() => {
  focusManager.setFocused(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Owner All Orders (F15)', () => {
  it('lists orders with money, status and payment; filters go to the server', async () => {
    const calls = mockApi({ ...signedInAs(OWNER), 'GET /orders': () => page([ownerOrder(331)]) });
    open('/owner/orders');
    const table = await screen.findByRole('table', { name: 'Orders' });
    for (const text of ['#331', 'Table 2 · Window', 'Rs 2,401', 'Served', 'Unpaid']) {
      expect(within(table).getByText(text)).toBeInTheDocument();
    }
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'READY' } });
    await waitFor(() => {
      expect(orderCalls(calls).at(-1)).toMatch(/\/orders\?status=READY$/);
    });
    fireEvent.change(screen.getByLabelText('Order number'), { target: { value: '#331' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find' }));
    await waitFor(() => {
      expect(orderCalls(calls).at(-1)).toMatch(/\?status=READY&orderNumber=331$/);
    });
    const before = orderCalls(calls).length;
    fireEvent.change(screen.getByLabelText('Order number'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find' }));
    expect(screen.getByText('Enter an order number, for example 331.')).toBeInTheDocument();
    expect(orderCalls(calls)).toHaveLength(before);
  });

  it('opens the detail with frozen prices, plain-text notes and who did each step', async () => {
    mockApi({
      ...signedInAs(OWNER),
      'GET /orders': () => page([ownerOrder(331)]),
      'GET /orders/o-331': () => ({
        status: 200,
        body: {
          ...ownerOrder(331),
          items: [{ name: 'Pizza', quantity: 2, unitPrice: '1200.50', lineTotal: '2401.00', instructions: NOTE }],
          timeline: [
            { status: 'PENDING', at: ago(30), by: null },
            { status: 'PREPARING', at: ago(20), by: 'Kitchen Test' },
          ],
          cancelReason: null,
        },
      }),
    });
    open('/owner/orders');
    const button = await screen.findByRole('button', { name: 'View order #331' });
    button.focus();
    fireEvent.click(button);
    const dialog = screen.getByRole('dialog', { name: 'Order #331' });
    expect(await within(dialog).findByText('Accepted by the kitchen · Kitchen Test')).toBeInTheDocument();
    expect(within(dialog).getByText('Rs 1,200.50 each')).toBeInTheDocument();
    expect(within(dialog).getByText(`Note: ${NOTE}`)).toBeInTheDocument();
    expect(dialog.querySelector('img')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(button).toHaveFocus();
  });

  it('loads more with the cursor; polls one page only and pauses while hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let first = true;
    const calls = mockApi({
      ...signedInAs(OWNER),
      'GET /orders': () => {
        const cursor = orderCalls(calls).at(-1)?.includes('cursor=300') === true;
        first = false;
        return cursor ? page([ownerOrder(299)]) : page([ownerOrder(300)], '300');
      },
    });
    open('/owner/orders');
    await screen.findByText('#300');
    expect(first).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(ORDERS_POLL_MS));
    expect(orderCalls(calls)).toHaveLength(2);
    act(() => {
      focusManager.setFocused(false);
    });
    await act(() => vi.advanceTimersByTimeAsync(ORDERS_POLL_MS * 3));
    expect(orderCalls(calls)).toHaveLength(2);
    await act(async () => {
      focusManager.setFocused(true);
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(orderCalls(calls)).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('#299')).toBeInTheDocument();
    expect(screen.getByText('#300')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
    expect(screen.getByText('Automatic updates paused')).toBeInTheDocument();
    const settled = orderCalls(calls).length;
    await act(() => vi.advanceTimersByTimeAsync(ORDERS_POLL_MS * 3));
    expect(orderCalls(calls)).toHaveLength(settled);
  });

  it('first-load error can be retried; a failed refresh keeps the list; empty states differ', async () => {
    let result: { status: number; body: unknown } = { status: 500, body: null };
    mockApi({ ...signedInAs(OWNER), 'GET /orders': () => result });
    open('/owner/orders');
    expect(await screen.findByText('Orders could not be loaded')).toBeInTheDocument();
    result = page([ownerOrder(331)]);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('#331')).toBeInTheDocument();
    result = { status: 500, body: null };
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText(/Showing the last loaded orders/)).toBeInTheDocument();
    expect(screen.getByText('#331')).toBeInTheDocument();
    result = page([]);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('No orders yet')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'READY' } });
    expect(await screen.findByText('No matching orders')).toBeInTheDocument();
  });
});

describe('Kitchen and waiter order pages (F15)', () => {
  it('kitchen history asks for the history view and shows no prices or actions', async () => {
    const calls = mockApi({
      ...signedInAs(COOK),
      'GET /orders': () => page([staffOrder(5, 'SERVED', { subtotal: '2401.00' }), staffOrder(4, 'CANCELLED')]),
    });
    open('/kitchen/history');
    const table = await screen.findByRole('table', { name: 'Finished orders' });
    expect(within(table).getByText('Served')).toBeInTheDocument();
    expect(within(table).getByText('Cancelled')).toBeInTheDocument();
    expect(within(table).getAllByText(`Note: ${NOTE}`)).toHaveLength(2);
    expect(table.querySelector('img')).toBeNull();
    expect(within(table).queryByRole('button')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/2401|2,401|Rs \d|[Pp]aid|Served by/);
    expect(orderCalls(calls)).toEqual([expect.stringMatching(/\/orders\?view=history$/)]);
  });

  it('waiter served orders mark the ones this waiter served', async () => {
    mockApi({
      ...signedInAs(WAITER),
      'GET /orders': () => page([staffOrder(5, 'SERVED', { servedByMe: true }), staffOrder(4, 'SERVED')]),
    });
    open('/waiter/served');
    const table = await screen.findByRole('table', { name: 'Served orders' });
    expect(within(table).getByText('You')).toBeInTheDocument();
    expect(within(table).getByText('Another waiter')).toBeInTheDocument();
  });

  it('waiter active orders show each status with its own clock, poll, and offer no action', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = mockApi({
      ...signedInAs(WAITER),
      'GET /orders': () => page([staffOrder(1, 'PENDING'), staffOrder(2, 'PREPARING'), staffOrder(3, 'READY')], '3'),
    });
    open('/waiter/orders');
    const card = async (n: number) => within(await screen.findByRole('region', { name: `Order #${String(n)}` }));
    expect((await card(1)).getByText('waiting 30 min')).toBeInTheDocument();
    expect((await card(1)).getByText('Waiting for kitchen')).toBeInTheDocument();
    expect((await card(2)).getByText('cooking 20 min')).toBeInTheDocument();
    expect((await card(3)).getByText('waiting 4 min')).toBeInTheDocument();
    expect((await card(3)).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Active orders (3+)' })).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(ORDERS_POLL_MS));
    expect(orderCalls(calls)).toHaveLength(2);
    expect(orderCalls(calls)[0]).toMatch(/view=active$/);
  });

  it.each([
    [COOK, '/owner/orders'],
    [WAITER, '/kitchen/history'],
    [COOK, '/waiter/served'],
    [OWNER, '/waiter/orders'],
  ] as const)('a signed-in %o is not given %s (no order request)', async (user, path) => {
    const calls = mockApi(signedInAs(user));
    open(path);
    await waitFor(() => {
      expect(calls).toHaveBeenCalled();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(orderCalls(calls)).toHaveLength(0);
  });
});

describe('Guest My Orders (F15)', () => {
  const bodies = (calls: Fetch) =>
    calls.mock.calls
      .filter(([url]) => urlOf(url).endsWith('/orders/track'))
      .map(([, init]) => JSON.parse(init?.body as string) as { trackingTokens: string[] });

  it('without orders on this phone: empty state and no request', async () => {
    const calls = mockApi({});
    open('/my-orders');
    expect(await screen.findByText('No orders on this phone')).toBeInTheDocument();
    // Maintenance Phase 3: the header may read the public branding (logo); nothing else is requested.
    expect(calls.mock.calls.every(([url]) => (url instanceof Request ? url.url : url.toString()).endsWith('/api/v1/branding'))).toBe(true);
  });

  it('sends this phone’s tokens in the body (never the URL), shows the progress and follows changes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    trackedOrders.add(TOKEN_A, 331);
    let status = 'PENDING';
    const calls = mockApi({
      'POST /orders/track': () => ({ status: 200, body: { orders: [myOrder(331, status), myOrder(999, 'READY')] } }),
    });
    open('/my-orders');
    const card = await screen.findByRole('region', { name: 'Order #331' });
    expect(within(card).getByText('We have your order. The kitchen will start it soon.')).toBeInTheDocument();
    expect(within(card).getByText(`Note: ${NOTE}`)).toBeInTheDocument();
    expect(card.querySelector('img')).toBeNull();
    // An order this phone did not place is not shown even if a response contained it.
    expect(screen.queryByText('Order #999')).not.toBeInTheDocument();
    expect(bodies(calls)[0]).toEqual({ trackingTokens: [TOKEN_A] });
    expect(calls.mock.calls.every(([url]) => !urlOf(url).includes(TOKEN_A))).toBe(true);

    status = 'READY';
    await act(() => vi.advanceTimersByTimeAsync(ORDERS_POLL_MS));
    expect(await within(card).findByText(/Your food is ready/)).toBeInTheDocument();
    const steps = within(card).getByRole('list', { name: 'Order progress' });
    expect(within(steps).getByText('Ready').closest('li')).toHaveAttribute('aria-current', 'step');
  });

  it('removing an order forgets its token on this phone only and keeps focus on the list', async () => {
    trackedOrders.add(TOKEN_A, 331);
    trackedOrders.add(TOKEN_B, 332);
    const calls = mockApi({
      'POST /orders/track': () => ({ status: 200, body: { orders: [myOrder(332, 'READY'), myOrder(331, 'SERVED')] } }),
    });
    open('/my-orders');
    fireEvent.click(await screen.findByRole('button', { name: 'Remove order #331 from this phone' }));
    expect(screen.queryByRole('region', { name: 'Order #331' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Order #332' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Orders on this phone (1)' })).toHaveFocus();
    expect(localStorage.getItem(TRACKED_KEY)).not.toContain(TOKEN_A);
    await waitFor(() => {
      expect(bodies(calls).at(-1)).toEqual({ trackingTokens: [TOKEN_B] });
    });
    expect(orderCalls(calls).every((url) => url.endsWith('/orders/track'))).toBe(true);
  });

  it('keeps the last status when a refresh fails, and explains a first-load failure', async () => {
    trackedOrders.add(TOKEN_A, 331);
    let result: { status: number; body: unknown } = { status: 500, body: null };
    mockApi({ 'POST /orders/track': () => result });
    open('/my-orders');
    expect(await screen.findByText(/Your order is safe with the restaurant/)).toBeInTheDocument();
    result = { status: 200, body: { orders: [myOrder(331, 'CANCELLED')] } };
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/This order was cancelled/)).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Order progress' })).not.toBeInTheDocument();
    result = { status: 500, body: null };
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText(/Showing the last known status/)).toBeInTheDocument();
    expect(screen.getByText(/This order was cancelled/)).toBeInTheDocument();
  });

  it('placing an order saves its token for tracking and links to My Orders', async () => {
    cart.setTable(TOKEN_B);
    cart.add({ id: 'm-1', name: 'Pizza', price: '1200.50' });
    const calls = mockApi({
      'GET /menu': () => ({
        status: 200,
        body: {
          categories: [
            { id: 'c', name: 'Pizza', items: [{ id: 'm-1', name: 'Pizza', description: null, price: '1200.50' }] },
          ],
        },
      }),
      'POST /orders/verify-table': () => ({ status: 200, body: { table: { number: 2, label: null } } }),
      'POST /orders': () => ({ status: 201, body: { order: myOrder(340, 'PENDING'), replayed: false } }),
      'POST /orders/track': () => ({ status: 200, body: { orders: [myOrder(340, 'PENDING')] } }),
    });
    open('/cart');
    const place = await screen.findByRole('button', { name: 'Place order' });
    await waitFor(() => {
      expect(place).toBeEnabled();
    });
    fireEvent.click(place);
    fireEvent.click(await screen.findByRole('link', { name: 'Track order' }));
    expect(await screen.findByRole('region', { name: 'Order #340' })).toBeInTheDocument();
    const placed = calls.mock.calls.find(([url, init]) => init?.method === 'POST' && urlOf(url).endsWith('/orders'));
    const sent = JSON.parse(placed?.[1]?.body as string) as { trackingToken: string };
    expect(bodies(calls)[0]).toEqual({ trackingTokens: [sent.trackingToken] });
  });
});
