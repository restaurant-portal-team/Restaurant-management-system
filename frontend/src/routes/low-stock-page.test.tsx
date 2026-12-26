import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app/router';
import { ingredientsQueryKey } from '../features/ingredients/use-ingredients';
import { ALERTS_POLL_MS } from '../features/stock-alerts/use-stock-alerts';
import { COOK, mockApi, OWNER, signedInAs } from '../test/mock-api';

type Fetch = ReturnType<typeof mockApi>;
const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : input.toString());
const callsTo = (calls: Fetch, path: string) => calls.mock.calls.filter(([url]) => urlOf(url).endsWith(path));

function alert(id: string, over: object = {}) {
  return {
    id,
    version: 1,
    ingredientId: `i-${id}`,
    ingredientName: 'Flour',
    unit: 'G',
    stockQuantity: '1500.500',
    minimumStock: '2000.000',
    stockStatus: 'LOW_STOCK',
    openedAt: '2026-12-24T06:00:00.000Z',
    isRead: false,
    ...over,
  };
}
const EGGS = {
  ingredientName: 'Eggs',
  unit: 'PCS',
  stockQuantity: '0.000',
  minimumStock: '12.000',
  stockStatus: 'OUT_OF_STOCK',
};

/** A tiny server with version-aware reading. `extra` adds unread alerts that only the count knows about. */
function server(initial = [alert('a1', EGGS), alert('a2')], extra = 0) {
  const state = { alerts: initial, extra, readStatus: 200 };
  const counts = () => ({
    activeCount: state.alerts.length + state.extra,
    unreadCount: state.alerts.filter((a) => !a.isRead).length + state.extra,
  });
  const calls = mockApi({
    ...signedInAs(OWNER),
    'GET /inventory/low-stock': () => ({ status: 200, body: { ...counts(), alerts: state.alerts } }),
    'GET /inventory/low-stock/count': () => ({ status: 200, body: counts() }),
    'POST /inventory/low-stock/read': (init) => {
      if (state.readStatus !== 200) return { status: state.readStatus, body: { message: 'Stock is busy. Try again.' } };
      const seen = (JSON.parse(init?.body as string) as { alerts: { id: string; version: number }[] }).alerts;
      state.alerts = state.alerts.map((a) =>
        seen.some((s) => s.id === a.id && s.version === a.version) ? { ...a, isRead: true } : a,
      );
      return { status: 200, body: { ...counts(), marked: 1, ignored: 0 } };
    },
  });
  return { state, calls };
}

async function open(path = '/owner/inventory/alerts') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={createMemoryRouter(routes, { initialEntries: [path] })} />
    </QueryClientProvider>,
  );
  await screen.findByRole('main');
  return client;
}
const main = () => within(screen.getByRole('main'));
const bell = (name: string | RegExp) => screen.findByRole('button', { name });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Low Stock Alerts page (F17)', () => {
  it('lists out of stock first with exact amounts and restock links', async () => {
    server();
    await open();
    expect(await main().findByRole('heading', { name: '1 out of stock, 1 low' })).toBeInTheDocument();
    const rows = main().getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent(/Eggs.*Out of stock.*New.*0 pcs left, minimum 12 pcs/);
    expect(rows[1]).toHaveTextContent(/Flour.*Low stock.*1,500\.5 g left, minimum 2,000 g/);
    expect(main().getByRole('link', { name: 'Restock Eggs' })).toHaveAttribute('href', '/owner/inventory/adjustments');
    expect(screen.getByRole('link', { name: 'Low Stock Alerts' })).toHaveAttribute('aria-current', 'page');
  });

  it('marks one alert, then all, sending exactly the seen versions; the alerts stay listed', async () => {
    const { calls } = server([
      alert('a1', { ...EGGS, version: 3 }),
      alert('a2'),
      alert('a3', { ingredientName: 'Salt' }),
    ]);
    await open();
    fireEvent.click(await main().findByRole('button', { name: 'Mark Eggs as read' }));
    await bell('Low stock alerts, 2 unread');
    expect(main().queryByRole('button', { name: 'Mark Eggs as read' })).not.toBeInTheDocument();
    expect(main().getByRole('heading', { level: 2 })).toHaveFocus();
    fireEvent.click(main().getByRole('button', { name: 'Mark all read' }));
    await bell('Low stock alerts');
    expect(main().getAllByRole('listitem')).toHaveLength(3);
    const bodies = callsTo(calls, '/read').map(([, init]) => JSON.parse(init?.body as string) as unknown);
    expect(bodies).toEqual([
      { alerts: [{ id: 'a1', version: 3 }] },
      {
        alerts: [
          { id: 'a2', version: 1 },
          { id: 'a3', version: 1 },
        ],
      },
    ]);
  });

  it('an alert that escalated after loading stays unread', async () => {
    const { state } = server([alert('a2')]);
    await open();
    const button = await main().findByRole('button', { name: 'Mark Flour as read' });
    state.alerts = [alert('a2', { version: 2, stockQuantity: '0.000', stockStatus: 'OUT_OF_STOCK' })];
    fireEvent.click(button);
    expect(await main().findByRole('heading', { name: '1 out of stock, 0 low' })).toBeInTheDocument();
    expect(main().getByRole('button', { name: 'Mark Flour as read' })).toBeInTheDocument();
  });

  it('shows a failed marking and keeps the alert unread', async () => {
    const { state } = server();
    state.readStatus = 503;
    await open();
    fireEvent.click(await main().findByRole('button', { name: 'Mark Flour as read' }));
    expect(await main().findByRole('alert')).toHaveTextContent('Stock is busy. Try again.');
    expect(main().getByRole('button', { name: 'Mark Flour as read' })).toBeEnabled();
  });

  it('has empty, error and malformed-answer states', async () => {
    const { state } = server([]);
    const client = await open();
    expect(await main().findByRole('heading', { name: 'No low stock' })).toBeInTheDocument();
    state.alerts = [alert('a1', { stockQuantity: '<img src=x>' })];
    client.clear();
    fireEvent.click(main().getByRole('button', { name: 'Refresh' }));
    expect(await main().findByText('Alerts could not be loaded')).toBeInTheDocument();
    expect(main().getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('polls every 30 seconds without overlapping requests, and pauses while hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { calls, state } = server();
    await open();
    await main().findByRole('heading', { name: '1 out of stock, 1 low' });
    const count = () => callsTo(calls, '/low-stock').length;
    const before = count();
    state.alerts = [alert('a2')];
    await act(() => vi.advanceTimersByTimeAsync(ALERTS_POLL_MS));
    expect(count()).toBe(before + 1);
    expect(await main().findByRole('heading', { name: '0 out of stock, 1 low' })).toBeInTheDocument();

    // A hanging request blocks the next poll instead of piling up.
    const answer = calls.getMockImplementation();
    calls.mockImplementation(() => new Promise<Response>(() => undefined));
    await act(() => vi.advanceTimersByTimeAsync(ALERTS_POLL_MS));
    const hanging = count();
    await act(() => vi.advanceTimersByTimeAsync(ALERTS_POLL_MS));
    expect(count()).toBe(hanging);
    if (answer) calls.mockImplementation(answer);
  });

  it('does not poll while the tab is hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { calls } = server();
    await open();
    await main().findByRole('heading', { name: '1 out of stock, 1 low' });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const before = calls.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(3 * ALERTS_POLL_MS));
    expect(calls.mock.calls.length).toBe(before);
  });
});

describe('Owner notification bell (F17)', () => {
  it('shows 99+ and opens a panel that closes with Escape (focus returns), outside click and navigation', async () => {
    server(undefined, 120);
    await open('/owner/settings');
    const button = await bell('Low stock alerts, 122 unread');
    expect(button).toHaveTextContent('99+');
    expect(button).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(button);
    const panel = within(screen.getByRole('region', { name: 'Low stock alerts' }));
    expect(await panel.findAllByRole('listitem')).toHaveLength(2);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Low stock alerts' })).not.toBeInTheDocument();
    expect(button).toHaveFocus();

    fireEvent.click(button);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('region', { name: 'Low stock alerts' })).not.toBeInTheDocument();

    fireEvent.click(button);
    fireEvent.click(screen.getByRole('link', { name: 'View all alerts' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Low Stock Alerts' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Low stock alerts' })).not.toBeInTheDocument();
  });

  it('marks all read from the panel', async () => {
    const { calls } = server();
    await open('/owner/settings');
    fireEvent.click(await bell('Low stock alerts, 2 unread'));
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Low stock alerts' })).toHaveTextContent('');
    });
    expect(callsTo(calls, '/read')).toHaveLength(1);
  });

  it('refreshes at once when stock changes in this browser', async () => {
    const { state } = server();
    const client = await open('/owner/settings');
    await bell('Low stock alerts, 2 unread');
    state.alerts = [];
    // What every ingredient, stock and adjustment mutation of F07/F08 does when it finishes.
    await act(() => client.invalidateQueries({ queryKey: ingredientsQueryKey }));
    await bell('Low stock alerts');
  });

  it('stays quiet when the count fails', async () => {
    mockApi(signedInAs(OWNER));
    await open('/owner/settings');
    expect(await bell('Low stock alerts')).toHaveTextContent('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('kitchen staff have no bell and send no alert request', async () => {
    const calls = mockApi(signedInAs(COOK));
    await open('/kitchen/profile');
    await screen.findByRole('heading', { level: 1, name: 'My Profile' });
    expect(screen.queryByRole('button', { name: /Low stock/ })).not.toBeInTheDocument();
    expect(calls.mock.calls.some(([url]) => urlOf(url).includes('low-stock'))).toBe(false);
  });
});
