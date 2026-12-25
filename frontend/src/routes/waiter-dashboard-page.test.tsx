import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app/router';
import { parseWaiterDashboard, type WaiterDashboardCounts } from '../features/dashboard/waiter-dashboard-api';
import { newerWaiterSnapshot, WAITER_DASHBOARD_POLL_MS } from '../features/dashboard/use-waiter-dashboard';
import { COOK, OWNER } from '../test/mock-api';

const ID = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const WAITER = { id: 'u-waiter', fullName: 'Sana Iqbal', email: 'waiter@example.com', role: 'WAITER' } as const;
const WAITER_2 = { id: 'u-waiter-2', fullName: 'Omar Raza', email: 'waiter2@example.com', role: 'WAITER' } as const;

function dashboard(over: Partial<WaiterDashboardCounts> & { generatedAt?: string; list?: unknown[] } = {}) {
  const now = Date.now();
  const { generatedAt, list, activeOrders, ...rest } = over;
  const counts = { activeTables: 3, pending: 2, preparing: 1, ready: 2, servedByYouToday: 5, ...rest };
  return {
    generatedAt: generatedAt ?? new Date(now).toISOString(),
    businessDate: '2026-12-25',
    timeZone: 'Asia/Karachi',
    counts: { ...counts, activeOrders: activeOrders ?? counts.pending + counts.preparing + counts.ready },
    ready: list ?? [
      { id: ID(1), orderNumber: 41, table: { number: 4, label: 'Window' }, readyAt: new Date(now - 12 * 60_000).toISOString(), itemCount: 3 },
      { id: ID(2), orderNumber: 43, table: { number: 2, label: null }, readyAt: new Date(now - 65_000).toISOString(), itemCount: 1 },
    ],
  };
}

interface Reply {
  status: number;
  body: unknown;
}
const json = ({ status, body }: Reply) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function stubFetch(
  answer: (url: URL) => Reply | Promise<Reply>,
  user: object = WAITER,
  serve: (id: string) => Reply | Promise<Reply> = (id) => ({
    status: 200,
    body: { order: { id, orderNumber: 41, status: 'SERVED', table: { number: 4, label: 'Window' }, items: [], readyAt: new Date().toISOString() }, replayed: false },
  }),
) {
  const urls: URL[] = [];
  const served: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = (input instanceof Request ? input.method : init?.method) ?? 'GET';
      const path = url.pathname.replace(/^\/api\/v1/, '');
      if (path === '/auth/me') return json({ status: 200, body: user });
      if (path === '/dashboard/waiter') {
        urls.push(url);
        return json(await answer(url));
      }
      const match = /^\/orders\/([^/]+)\/mark-served$/.exec(path);
      if (method === 'POST' && match?.[1] !== undefined) {
        served.push(match[1]);
        return json(await serve(match[1]));
      }
      return json({ status: 404, body: { message: 'Not Found' } });
    }),
  );
  return { urls, served };
}

async function open(path = '/waiter', client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={createMemoryRouter(routes, { initialEntries: [path] })} />
    </QueryClientProvider>,
  );
  await screen.findByRole('main');
  return client;
}
const main = () => within(screen.getByRole('main'));
const loaded = () => main().findByRole('link', { name: /Ready to serve: 2/ });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Waiter dashboard (F20)', () => {
  it('shows six server counts; actionable ones link to existing lists, informational ones are not clickable', async () => {
    const { urls } = stubFetch(() => ({ status: 200, body: dashboard() }));
    await open();
    expect(await main().findByRole('heading', { level: 1, name: 'Welcome, Sana' })).toBeInTheDocument();
    expect(await loaded()).toHaveAttribute('href', '/waiter/ready');
    expect(main().getByRole('link', { name: /Active orders: 5/ })).toHaveAttribute('href', '/waiter/orders');
    expect(main().getByRole('link', { name: /Pending: 2/ })).toHaveAttribute('href', '/waiter/orders');
    expect(main().getByRole('link', { name: /Preparing: 1/ })).toHaveAttribute('href', '/waiter/orders');
    for (const name of ['Active tables: 3', 'Served by you today: 5']) {
      const card = main().getByRole('group', { name });
      expect(card).not.toHaveAttribute('href');
      expect(within(card).queryByRole('link')).not.toBeInTheDocument();
    }
    expect(urls[0]?.search).toBe('');
  });

  it('lists READY orders with table, item quantity, ready time and waiting time, each with a Serve button', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-25T10:00:00.000Z'));
    stubFetch(() => ({ status: 200, body: dashboard() }));
    await open();
    await loaded();
    const first = (await main().findByText('#41')).closest('li');
    expect(first).toHaveTextContent('Table 4 · Window');
    expect(first).toHaveTextContent('3 items');
    expect(first).toHaveTextContent(/Ready since .* · 12 min/);
    expect(within(first as HTMLElement).getByRole('button', { name: 'Serve order #41' })).toBeInTheDocument();
    expect(main().getByText('#43').closest('li')).toHaveTextContent('1 item');
  });

  it('links to the full list when more orders are ready than shown', async () => {
    stubFetch(() => ({ status: 200, body: dashboard({ ready: 12 }) }));
    await open();
    expect(await main().findByRole('link', { name: 'See all 12 ready orders' })).toHaveAttribute('href', '/waiter/ready');
  });

  it('shows an empty state for an empty operational state', async () => {
    stubFetch(() => ({
      status: 200,
      body: dashboard({ activeTables: 0, pending: 0, preparing: 0, ready: 0, servedByYouToday: 0, list: [] }),
    }));
    await open();
    expect(await main().findByText('Nothing to serve')).toBeInTheDocument();
    expect(main().getByRole('link', { name: /Active orders: 0/ })).toBeInTheDocument();
    expect(main().getByRole('group', { name: 'Active tables: 0' })).toBeInTheDocument();
  });

  it('serves through the F14 confirmation and endpoint, then re-reads the dashboard (no optimistic counts)', async () => {
    let figures = dashboard();
    const { urls, served } = stubFetch(() => ({ status: 200, body: figures }));
    await open();
    await loaded();
    fireEvent.click(main().getByRole('button', { name: 'Serve order #41' }));
    const dialog = await screen.findByRole('dialog', { name: 'Serve order #41?' });
    // The count does not move before the server confirms.
    expect(main().getByRole('group', { name: 'Served by you today: 5' })).toBeInTheDocument();
    const before = urls.length;
    figures = dashboard({ list: [dashboard().ready[1]], ready: 1, servedByYouToday: 6 });
    fireEvent.click(within(dialog).getByRole('button', { name: /Confirm Served/ }));
    expect(await main().findByText('Order #41 was served to Table 4 · Window.')).toBeInTheDocument();
    expect(served).toEqual([ID(1)]);
    expect(await main().findByRole('group', { name: 'Served by you today: 6' })).toBeInTheDocument();
    expect(urls.length).toBeGreaterThan(before);
    expect(main().queryByText('#41')).not.toBeInTheDocument();
  });

  it('prevents duplicate serve requests while one is running', async () => {
    let finish: (r: Reply) => void = () => undefined;
    const { served } = stubFetch(
      () => ({ status: 200, body: dashboard() }),
      WAITER,
      () =>
        new Promise<Reply>((r) => {
          finish = r;
        }),
    );
    await open();
    await loaded();
    fireEvent.click(main().getByRole('button', { name: 'Serve order #41' }));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: /Confirm Served/ });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => {
      expect(served).toHaveLength(1);
    });
    finish({ status: 409, body: { statusCode: 409, message: 'Order #41 was already served by another waiter.' } });
    expect(await main().findByText('Order #41 was already served by another waiter.')).toBeInTheDocument();
    expect(served).toHaveLength(1);
  });

  it('reports a concurrent serve by another waiter and refreshes the figures', async () => {
    const { urls } = stubFetch(
      () => ({ status: 200, body: dashboard() }),
      WAITER,
      () => ({ status: 409, body: { statusCode: 409, message: 'This order has already been served.' } }),
    );
    await open();
    await loaded();
    const before = urls.length;
    fireEvent.click(main().getByRole('button', { name: 'Serve order #41' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /Confirm Served/ }));
    expect(await main().findByRole('alert')).toHaveTextContent('This order has already been served.');
    await waitFor(() => {
      expect(urls.length).toBeGreaterThan(before);
    });
  });

  it('shows an error with retry when the first load is refused', async () => {
    let reply: Reply = { status: 400, body: { statusCode: 400, message: 'This endpoint does not accept query parameters.' } };
    stubFetch(() => reply);
    await open();
    const alert = await main().findByRole('alert');
    expect(within(alert).getByText('Could not load the waiter dashboard')).toBeInTheDocument();
    reply = { status: 200, body: dashboard() };
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await loaded();
  });

  it('polls every 30 s, keeps the last figures on failure and never overlaps', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reply: () => Reply | Promise<Reply> = () => ({ status: 200, body: dashboard() });
    const { urls } = stubFetch(() => reply());
    await open();
    await loaded();
    const first = urls.length;
    reply = () => ({ status: 200, body: dashboard({ pending: 6 }) });
    await act(() => vi.advanceTimersByTimeAsync(WAITER_DASHBOARD_POLL_MS));
    expect(await main().findByRole('link', { name: /Pending: 6/ })).toBeInTheDocument();
    expect(urls).toHaveLength(first + 1);
    reply = () => ({ status: 400, body: { statusCode: 400, message: 'Bad Request' } });
    await act(() => vi.advanceTimersByTimeAsync(WAITER_DASHBOARD_POLL_MS));
    expect(await main().findByText(/Could not refresh/)).toBeInTheDocument();
    expect(main().getByRole('link', { name: /Pending: 6/ })).toBeInTheDocument();
    reply = () => new Promise<Reply>(() => undefined);
    await act(() => vi.advanceTimersByTimeAsync(WAITER_DASHBOARD_POLL_MS));
    const hanging = urls.length;
    await act(() => vi.advanceTimersByTimeAsync(2 * WAITER_DASHBOARD_POLL_MS));
    expect(urls).toHaveLength(hanging);
  });

  it('does not poll while the tab is hidden and refreshes when it becomes visible again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { urls } = stubFetch(() => ({ status: 200, body: dashboard() }));
    await open();
    await loaded();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const before = urls.length;
    await act(() => vi.advanceTimersByTimeAsync(3 * WAITER_DASHBOARD_POLL_MS));
    expect(urls).toHaveLength(before);
    visibility.mockReturnValue('visible');
    act(() => {
      window.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => {
      expect(urls.length).toBeGreaterThan(before);
    });
  });

  it('ages the figures by the snapshot time and shows that time', async () => {
    const old = new Date(Date.now() - 120_000).toISOString();
    stubFetch(() => ({ status: 200, body: dashboard({ generatedAt: old }) }));
    await open();
    await loaded();
    expect(await main().findByText('These figures may be out of date.')).toBeInTheDocument();
    expect(main().getByText(/Figures as of/).querySelector('time')).toHaveAttribute('dateTime', old);
  });

  it('never serves figures cached for another waiter (cache scoped to the signed-in user)', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['dashboard', 'waiter', WAITER_2.id], dashboard({ servedByYouToday: 77 }));
    client.setQueryData(['dashboard', 'waiter'], dashboard({ servedByYouToday: 66 }));
    stubFetch(() => new Promise<Reply>(() => undefined));
    await open('/waiter', client);
    expect(await main().findByLabelText('Loading the waiter dashboard')).toBeInTheDocument();
    expect(main().queryByRole('group', { name: /Served by you today: (77|66)/ })).not.toBeInTheDocument();
  });

  it('manual refresh requests new figures and is disabled while a request runs', async () => {
    let resolve: (r: Reply) => void = () => undefined;
    let pending = false;
    const { urls } = stubFetch(() => {
      if (!pending) return { status: 200, body: dashboard() };
      return new Promise<Reply>((r) => {
        resolve = r;
      });
    });
    await open();
    await loaded();
    pending = true;
    const button = main().getByRole('button', { name: 'Refresh the waiter dashboard' });
    fireEvent.click(button);
    await waitFor(() => {
      expect(button).toBeDisabled();
    });
    const count = urls.length;
    fireEvent.click(button);
    expect(urls).toHaveLength(count);
    resolve({ status: 200, body: dashboard({ pending: 9 }) });
    expect(await main().findByRole('link', { name: /Pending: 9/ })).toBeInTheDocument();
  });

  it.each([401, 403])('hides the last figures at once after an authorization loss (%i)', async (status) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reply: () => Reply = () => ({ status: 200, body: dashboard() });
    stubFetch(() => reply());
    await open();
    await loaded();
    reply = () => ({ status, body: { statusCode: status, message: 'Forbidden' } });
    await act(() => vi.advanceTimersByTimeAsync(WAITER_DASHBOARD_POLL_MS));
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: /Ready to serve: 2/ })).not.toBeInTheDocument();
    });
    expect(screen.queryByText('#41')).not.toBeInTheDocument();
  });

  it.each([
    ['owner', OWNER],
    ['kitchen staff', COOK],
  ])('is not reachable for the %s: no waiter figures are requested', async (_name, user) => {
    const { urls } = stubFetch(() => ({ status: 200, body: dashboard() }), user);
    await open('/waiter');
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: /Ready to serve/ })).not.toBeInTheDocument();
    });
    expect(urls).toHaveLength(0);
  });
});

describe('waiter dashboard data guards (F20)', () => {
  it('an older snapshot never replaces a newer one', () => {
    const newer = parseWaiterDashboard(dashboard({ generatedAt: '2026-12-25T10:00:30.000Z' }));
    const older = parseWaiterDashboard(dashboard({ generatedAt: '2026-12-25T10:00:00.000Z', pending: 9 }));
    expect(newerWaiterSnapshot(newer, older)).toBe(newer);
    expect(newerWaiterSnapshot(older, newer)).toBe(newer);
    expect(newerWaiterSnapshot(undefined, older)).toBe(older);
  });

  it.each([
    ['a missing count', { ...dashboard(), counts: { pending: 1, preparing: 1, ready: 1, activeOrders: 3, activeTables: 1 } }],
    ['active orders that do not add up', dashboard({ activeOrders: 9 })],
    ['more active tables than active orders', dashboard({ activeTables: 9 })],
    ['a bad business date', { ...dashboard(), businessDate: '25-12-2026' }],
    ['an instant with an offset', { ...dashboard(), generatedAt: '2026-12-25T15:00:00.000+05:00' }],
    ['a ready order with a local time', { ...dashboard(), ready: [{ ...(dashboard().ready[0] as object), readyAt: '2026-12-25 15:00' }] }],
    ['more than 8 ready orders', { ...dashboard(), ready: Array.from({ length: 9 }, () => dashboard().ready[0]) }],
  ])('refuses %s', (_name, body) => {
    expect(() => parseWaiterDashboard(body)).toThrow('Unexpected response from the server.');
  });
});
