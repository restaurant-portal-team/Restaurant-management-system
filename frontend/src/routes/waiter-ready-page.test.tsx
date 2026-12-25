import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app/router';
import { isUnknownOutcome, WAITER_POLL_MS } from '../features/waiter/waiter-api';
import { ApiError } from '../lib/api-client';
import { COOK, mockApi, OWNER, signedInAs } from '../test/mock-api';

const WAITER = { id: 'u-waiter', fullName: 'Sana Ali', email: 'waiter@example.com', role: 'WAITER' } as const;
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const order = (overrides: Record<string, unknown> = {}) => ({
  id: 'o-1',
  orderNumber: 331,
  status: 'READY',
  table: { number: 2, label: 'Window' },
  items: [{ name: 'Chicken Pizza', quantity: 2, instructions: '<img src=x onerror=alert(1)>' }],
  readyAt: minutesAgo(4),
  ...overrides,
});
const O1 = order();
const O2 = order({ id: 'o-2', orderNumber: 332, table: { number: 5, label: null }, items: [], readyAt: minutesAgo(1) });
const SERVED = { status: 200, body: { replayed: false, order: { ...O1, status: 'SERVED' } } };
const LIST = 'GET /waiter/ready-orders';
const SERVE = 'POST /orders/o-1/mark-served';
const ready = (orders: object[], hasMore = false) => ({ status: 200, body: { orders, hasMore } });

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={createMemoryRouter(routes, { initialEntries: ['/waiter/ready'] })} />
    </QueryClientProvider>,
  );
}
type Fetch = ReturnType<typeof mockApi>;
const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : input.toString());
const count = (calls: Fetch, method: string, part: string) =>
  calls.mock.calls.filter(([url, init]) => (init?.method ?? 'GET') === method && urlOf(url).includes(part)).length;
const openButton = () => screen.findByRole('button', { name: 'Mark order #331 served' });
const confirmButton = () => screen.getByRole('button', { name: 'Confirm Served' });

afterEach(() => {
  focusManager.setFocused(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('isUnknownOutcome', () => {
  it('separates "may have been applied" from a definite refusal', () => {
    for (const status of [null, 200, 500, 502, 504]) expect(isUnknownOutcome(new ApiError('x', status))).toBe(true);
    for (const status of [400, 401, 403, 404, 409, 429, 503]) {
      expect(isUnknownOutcome(new ApiError('x', status))).toBe(false);
    }
  });
});

describe('Waiter Ready to Serve page (F14)', () => {
  it('shows table, dishes, plain-text notes and the wait since the order became ready', async () => {
    mockApi({
      ...signedInAs(WAITER),
      [LIST]: () => ready([{ ...O1, createdAt: minutesAgo(55), subtotal: '900' }, O2]),
    });
    renderPage();
    const card = await screen.findByRole('region', { name: 'Order #331' });
    expect(within(card).getByText('Table 2 · Window')).toBeInTheDocument();
    expect(within(card).getByText('Note: <img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(card.querySelector('img')).toBeNull();
    expect(within(card).getByText('waiting 4 min')).toBeInTheDocument();
    expect(screen.getByText('Table 5')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Rs \d|900|[Pp]rice|[Pp]aid/);
    expect(screen.queryByText(/More orders are ready/)).not.toBeInTheDocument();
  });

  it('asks for confirmation first; Cancel sends nothing and returns focus to the button', async () => {
    const calls = mockApi({ ...signedInAs(WAITER), [LIST]: () => ready([O1]), [SERVE]: () => SERVED });
    renderPage();
    const button = await openButton();
    button.focus();
    fireEvent.click(button);
    const dialog = screen.getByRole('dialog', { name: 'Serve order #331?' });
    expect(within(dialog).getByText('#331')).toBeInTheDocument();
    expect(within(dialog).getByText('Table 2 · Window')).toBeInTheDocument();
    expect(within(dialog).getByText(/food for this order has been delivered/)).toBeInTheDocument();
    expect(within(dialog).getByText('This action cannot be undone.')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(button).toHaveFocus();
    expect(count(calls, 'POST', 'mark-served')).toBe(0);
  });

  it('confirm: one POST without a body even on a double click; card removed, announced, focus on the list', async () => {
    let served = false;
    const calls = mockApi({
      ...signedInAs(WAITER),
      [LIST]: () => ready(served ? [O2] : [O1, O2]),
      [SERVE]: () => {
        served = true;
        return SERVED;
      },
    });
    renderPage();
    const button = await openButton();
    button.focus();
    fireEvent.click(button);
    const confirm = confirmButton();
    fireEvent.click(confirm);
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirm);
    // While the request runs the dialog cannot be dismissed.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    expect(await screen.findByText('Order #331 was served to Table 2 · Window.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Order #331' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Order #332' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Ready to serve (1)' })).toHaveFocus();
    expect(count(calls, 'POST', 'mark-served')).toBe(1);
    expect(calls.mock.calls.find(([, init]) => init?.method === 'POST')?.[1]?.body).toBeUndefined();
  });

  it('a list answer that was requested before serving cannot bring the order back', async () => {
    const pending: ((orders: object[]) => void)[] = [];
    let hold = false;
    const base = mockApi({ ...signedInAs(WAITER), [LIST]: () => ready([O1, O2]), [SERVE]: () => SERVED });
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      hold && urlOf(input).includes('ready-orders')
        ? new Promise<Response>((resolve) => {
            pending.push((orders) => {
              resolve(new Response(JSON.stringify({ orders, hasMore: false }), { status: 200 }));
            });
          })
        : base(input, init),
    );
    renderPage();
    const button = await openButton();
    hold = true;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(pending).toHaveLength(1);
    });
    fireEvent.click(button);
    fireEvent.click(confirmButton());
    await screen.findByText(/Order #331 was served/);
    await waitFor(() => {
      expect(pending).toHaveLength(2);
    });
    await act(async () => {
      pending[0]?.([O1, O2]); // stale
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByRole('heading', { name: 'Order #331' })).not.toBeInTheDocument();
    await act(async () => {
      pending[1]?.([O2]);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(1);
  });

  it('lost response: says the outcome is unknown, keeps the dialog, and a retry (replay) succeeds', async () => {
    let attempts = 0;
    const calls = mockApi({
      ...signedInAs(WAITER),
      [LIST]: () => ready(attempts > 1 ? [] : [O1]),
      [SERVE]: () => {
        attempts += 1;
        if (attempts === 1) throw new TypeError('network down');
        return { status: 200, body: { ...SERVED.body, replayed: true } };
      },
    });
    renderPage();
    fireEvent.click(await openButton());
    fireEvent.click(confirmButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not confirm whether order #331 was served/);
    expect(screen.getByRole('button', { name: 'Try again' })).toHaveAttribute('aria-disabled', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/Order #331 was served to/)).toBeInTheDocument();
    expect(count(calls, 'POST', '/orders/o-1/mark-served')).toBe(2);
  });

  it('confirmed failure (503): shows the server message, not an unknown outcome', async () => {
    const message = 'The system is busy right now. The order was not changed. Please try again.';
    mockApi({
      ...signedInAs(WAITER),
      [LIST]: () => ready([O1]),
      [SERVE]: () => ({ status: 503, body: { statusCode: 503, message } }),
    });
    renderPage();
    fireEvent.click(await openButton());
    fireEvent.click(confirmButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByText(/could not confirm/)).not.toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('served by another waiter (409): closes the dialog, explains it and refreshes the list', async () => {
    const message = 'Order #331 was already served by another waiter.';
    let conflict = false;
    mockApi({
      ...signedInAs(WAITER),
      [LIST]: () => ready(conflict ? [O2] : [O1, O2]),
      [SERVE]: () => {
        conflict = true;
        return { status: 409, body: { statusCode: 409, message } };
      },
    });
    renderPage();
    fireEvent.click(await openButton());
    fireEvent.click(confirmButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Order #331' })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('heading', { name: 'Order #332' })).toBeInTheDocument();
  });

  it('says so when more orders exist than the list shows', async () => {
    mockApi({ ...signedInAs(WAITER), [LIST]: () => ready([O1, O2], true) });
    renderPage();
    expect(await screen.findByText(/More orders are ready than this list can show/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Ready to serve (2+)' })).toBeInTheDocument();
  });

  it('polls every 10 s without overlapping, pauses while hidden and refreshes when visible again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = mockApi({ ...signedInAs(WAITER), [LIST]: () => ready([O1]) });
    renderPage();
    await openButton();
    const lists = () => count(calls, 'GET', 'ready-orders');
    expect(lists()).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(WAITER_POLL_MS));
    expect(lists()).toBe(2);
    act(() => {
      focusManager.setFocused(false);
    });
    await act(() => vi.advanceTimersByTimeAsync(WAITER_POLL_MS * 3));
    expect(lists()).toBe(2);
    await act(async () => {
      focusManager.setFocused(true);
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(lists()).toBe(3);

    // A slow answer: the next polls wait for it instead of starting another request.
    let slow = 0;
    vi.stubGlobal('fetch', (url: RequestInfo | URL, init?: RequestInit) => {
      // Only the ready-orders list is counted (header profile/branding requests are unrelated to this poll).
      if (urlOf(url).includes('ready-orders')) slow += 1;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('aborted'));
        });
      });
    });
    await act(() => vi.advanceTimersByTimeAsync(WAITER_POLL_MS * 3));
    expect(slow).toBe(1);
    expect(screen.getByRole('heading', { name: 'Order #331' })).toBeInTheDocument();
  });

  it('a failed background refresh keeps the last list; first-load failure offers a retry; then empty', async () => {
    let result: { status: number; body: unknown } = { status: 500, body: { message: 'Internal server error' } };
    mockApi({ ...signedInAs(WAITER), [LIST]: () => result });
    renderPage();
    expect(await screen.findByText('Orders could not be loaded')).toBeInTheDocument();
    result = ready([O1]);
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByRole('heading', { name: 'Order #331' })).toBeInTheDocument();
    result = { status: 500, body: null };
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText(/Showing the last loaded orders/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Order #331' })).toBeInTheDocument();
    result = ready([]);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Nothing to serve')).toBeInTheDocument();
  });

  it.each([
    ['owner', OWNER],
    ['cook', COOK],
  ] as const)('the %s is not given the waiter page (no waiter API call)', async (_, user) => {
    const calls = mockApi({ ...signedInAs(user) });
    renderPage();
    await waitFor(() => {
      expect(calls).toHaveBeenCalled();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(count(calls, 'GET', '/waiter/')).toBe(0);
  });
});
