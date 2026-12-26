import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app/router';
import { type KitchenDashboard, parseKitchenDashboard } from '../features/dashboard/kitchen-dashboard-api';
import { KITCHEN_DASHBOARD_POLL_MS, newerOf } from '../features/dashboard/use-kitchen-dashboard';
import { COOK, OWNER } from '../test/mock-api';

const ID = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;

function dashboard(over: Partial<KitchenDashboard['counts']> & { generatedAt?: string; recent?: unknown[] } = {}) {
  const now = Date.now();
  return {
    generatedAt: over.generatedAt ?? new Date(now).toISOString(),
    businessDate: '2026-12-25',
    timeZone: 'Asia/Karachi',
    counts: { pending: 2, preparing: 1, ready: 3, readyToday: 7, ...over },
    recent: over.recent ?? [
      {
        id: ID(1),
        orderNumber: 41,
        status: 'PENDING',
        table: { number: 4, label: 'Window' },
        since: new Date(now - 12 * 60_000).toISOString(),
        itemCount: 3,
      },
      {
        id: ID(2),
        orderNumber: 39,
        status: 'PREPARING',
        table: { number: 2, label: null },
        since: new Date(now - 65 * 60_000).toISOString(),
        itemCount: 1,
      },
    ],
  };
}

interface Reply {
  status: number;
  body: unknown;
}
const json = ({ status, body }: Reply) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function stubFetch(answer: (url: URL) => Reply | Promise<Reply>, user: object = COOK) {
  const urls: URL[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const path = url.pathname.replace(/^\/api\/v1/, '');
      if (path === '/auth/me') return json({ status: 200, body: user });
      if (path === '/dashboard/kitchen') {
        urls.push(url);
        return json(await answer(url));
      }
      return json({ status: 404, body: { message: 'Not Found' } });
    }),
  );
  return { urls };
}

async function open(path = '/kitchen', client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={createMemoryRouter(routes, { initialEntries: [path] })} />
    </QueryClientProvider>,
  );
  await screen.findByRole('main');
}
const main = () => within(screen.getByRole('main'));
const loaded = () => main().findByRole('link', { name: /New orders: 2/ });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Kitchen dashboard (F19)', () => {
  it('shows the server counts; New/Preparing/Ready link to their lists and Made Ready Today is informational', async () => {
    const { urls } = stubFetch(() => ({ status: 200, body: dashboard() }));
    await open();
    expect(await main().findByRole('heading', { level: 1, name: 'Welcome, Bilal' })).toBeInTheDocument();
    expect(await loaded()).toHaveAttribute('href', '/kitchen/new');
    expect(main().getByRole('link', { name: /Preparing: 1/ })).toHaveAttribute('href', '/kitchen/preparing');
    expect(main().getByRole('link', { name: /Ready: 3/ })).toHaveAttribute('href', '/kitchen/ready');
    const today = main().getByRole('group', { name: 'Made ready today: 7' });
    expect(today).not.toHaveAttribute('href');
    expect(within(today).queryByRole('link')).not.toBeInTheDocument();
    expect(urls[0]?.search).toBe('');
  });

  it('lists actionable orders with table, item quantity, status timestamp and waiting time, linked to their list', async () => {
    // Deterministic clock: only Date is faked (timers stay real), so "now" is the same instant for fixture and page.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-25T10:00:00.000Z'));
    stubFetch(() => ({ status: 200, body: dashboard() }));
    await open();
    await loaded();
    const first = (await main().findByText('#41')).closest('a');
    expect(first).toHaveAttribute('href', '/kitchen/new');
    expect(first).toHaveTextContent('Table 4 · Window');
    expect(first).toHaveTextContent('3 items');
    expect(first).toHaveTextContent(/Waiting since .* · 12 min$/);
    const second = main().getByText('#39').closest('a');
    expect(second).toHaveAttribute('href', '/kitchen/preparing');
    expect(second).toHaveTextContent('1 item');
    expect(second).toHaveTextContent(/Preparing since .* · 1 h 5 min$/);
  });

  it('shows an empty state when nothing is waiting', async () => {
    stubFetch(() => ({ status: 200, body: dashboard({ pending: 0, preparing: 0, ready: 0, readyToday: 0, recent: [] }) }));
    await open();
    expect(await main().findByText('No orders waiting')).toBeInTheDocument();
    expect(main().getByRole('link', { name: /New orders: 0/ })).toBeInTheDocument();
  });

  it('shows an error with retry when the first load is refused', async () => {
    let reply: Reply = { status: 400, body: { statusCode: 400, message: 'This endpoint does not accept query parameters.' } };
    stubFetch(() => reply);
    await open();
    const alert = await main().findByRole('alert');
    expect(within(alert).getByText('Could not load the kitchen dashboard')).toBeInTheDocument();
    expect(within(alert).getByText('This endpoint does not accept query parameters.')).toBeInTheDocument();
    reply = { status: 200, body: dashboard() };
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await loaded();
  });

  it('polls every 30 s, keeps the last figures on failure, never overlaps and pauses while hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reply: () => Reply | Promise<Reply> = () => ({ status: 200, body: dashboard() });
    const { urls } = stubFetch(() => reply());
    await open();
    await loaded();
    const first = urls.length;

    reply = () => ({ status: 200, body: dashboard({ pending: 5 }) });
    await act(() => vi.advanceTimersByTimeAsync(KITCHEN_DASHBOARD_POLL_MS));
    expect(await main().findByRole('link', { name: /New orders: 5/ })).toBeInTheDocument();
    expect(urls).toHaveLength(first + 1);

    // 400 is not retried (503 and network errors are retried with backoff by the shared F18 policy).
    reply = () => ({ status: 400, body: { statusCode: 400, message: 'Bad Request' } });
    await act(() => vi.advanceTimersByTimeAsync(KITCHEN_DASHBOARD_POLL_MS));
    expect(await main().findByText(/Could not refresh/)).toBeInTheDocument();
    expect(main().getByRole('link', { name: /New orders: 5/ })).toBeInTheDocument();

    reply = () => new Promise<Reply>(() => undefined);
    await act(() => vi.advanceTimersByTimeAsync(KITCHEN_DASHBOARD_POLL_MS));
    const hanging = urls.length;
    await act(() => vi.advanceTimersByTimeAsync(2 * KITCHEN_DASHBOARD_POLL_MS));
    expect(urls).toHaveLength(hanging);
  });

  it('does not poll while the tab is hidden and refreshes when it becomes visible again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { urls } = stubFetch(() => ({ status: 200, body: dashboard() }));
    await open();
    await loaded();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const before = urls.length;
    await act(() => vi.advanceTimersByTimeAsync(3 * KITCHEN_DASHBOARD_POLL_MS));
    expect(urls).toHaveLength(before);
    visibility.mockReturnValue('visible');
    act(() => {
      window.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => {
      expect(urls.length).toBeGreaterThan(before);
    });
  });

  it('ages the figures by the snapshot time, not the fetch time', async () => {
    // A successful, fresh fetch of a snapshot generated 2 minutes ago is already flagged; its own time is shown.
    const old = new Date(Date.now() - 120_000).toISOString();
    stubFetch(() => ({ status: 200, body: dashboard({ generatedAt: old }) }));
    await open();
    await loaded();
    expect(await main().findByText('These figures may be out of date.')).toBeInTheDocument();
    expect(main().getByText(/Figures as of/).querySelector('time')).toHaveAttribute('dateTime', old);
  });

  it('never serves figures cached for another account (cache is scoped to the signed-in user)', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['dashboard', 'kitchen', 'u-previous-cook'], dashboard({ pending: 77 }));
    client.setQueryData(['dashboard', 'kitchen'], dashboard({ pending: 66 }));
    stubFetch(() => new Promise<Reply>(() => undefined));
    await open('/kitchen', client);
    expect(await main().findByLabelText('Loading the kitchen dashboard')).toBeInTheDocument();
    expect(main().queryByRole('link', { name: /New orders: (77|66)/ })).not.toBeInTheDocument();
  });

  it('flags figures as possibly out of date when no update arrives', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reply: () => Reply | Promise<Reply> = () => ({ status: 200, body: dashboard() });
    stubFetch(() => reply());
    await open();
    await loaded();
    expect(main().queryByText('These figures may be out of date.')).not.toBeInTheDocument();
    reply = () => new Promise<Reply>(() => undefined);
    await act(() => vi.advanceTimersByTimeAsync(4 * KITCHEN_DASHBOARD_POLL_MS));
    expect(await main().findByText('These figures may be out of date.')).toBeInTheDocument();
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
    const button = main().getByRole('button', { name: 'Refresh the kitchen dashboard' });
    fireEvent.click(button);
    await waitFor(() => {
      expect(button).toBeDisabled();
    });
    const count = urls.length;
    fireEvent.click(button);
    expect(urls).toHaveLength(count);
    resolve({ status: 200, body: dashboard({ pending: 9 }) });
    expect(await main().findByRole('link', { name: /New orders: 9/ })).toBeInTheDocument();
  });

  it.each([401, 403])('hides the last figures at once after an authorization loss (%i)', async (status) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reply: () => Reply = () => ({ status: 200, body: dashboard() });
    stubFetch(() => reply());
    await open();
    await loaded();
    reply = () => ({ status, body: { statusCode: status, message: 'Forbidden' } });
    await act(() => vi.advanceTimersByTimeAsync(KITCHEN_DASHBOARD_POLL_MS));
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: /New orders: 2/ })).not.toBeInTheDocument();
    });
    expect(screen.queryByText('#41')).not.toBeInTheDocument();
  });

  it('is not reachable for other roles: the owner workspace never requests kitchen figures', async () => {
    const { urls } = stubFetch(() => ({ status: 200, body: dashboard() }), OWNER);
    await open('/kitchen');
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: /New orders/ })).not.toBeInTheDocument();
    });
    expect(urls).toHaveLength(0);
  });
});

describe('kitchen dashboard data guards (F19)', () => {
  it('an older snapshot never replaces a newer one', () => {
    const newer = parseKitchenDashboard(dashboard({ generatedAt: '2026-12-25T10:00:30.000Z' }));
    const older = parseKitchenDashboard(dashboard({ generatedAt: '2026-12-25T10:00:00.000Z', pending: 99 }));
    expect(newerOf(newer, older)).toBe(newer);
    expect(newerOf(older, newer)).toBe(newer);
    expect(newerOf(undefined, older)).toBe(older);
  });

  it.each([
    ['a missing count', { ...dashboard(), counts: { pending: 1, preparing: 1, ready: 1 } }],
    ['a READY recent order', { ...dashboard(), recent: [{ ...dashboard().recent[0] as object, status: 'READY' }] }],
    ['a bad business date', { ...dashboard(), businessDate: '25-12-2026' }],
    ['a bad instant', { ...dashboard(), generatedAt: 'yesterday' }],
    ['an instant with an offset', { ...dashboard(), generatedAt: '2026-12-25T15:00:00.000+05:00' }],
    ['an instant without a zone', { ...dashboard(), generatedAt: '2026-12-25T10:00:00.000' }],
    [
      'a recent order with a local time',
      { ...dashboard(), recent: [{ ...(dashboard().recent[0] as object), since: '2026-12-25 15:00' }] },
    ],
    ['more than 8 recent orders', { ...dashboard(), recent: Array.from({ length: 9 }, () => dashboard().recent[0]) }],
  ])('refuses %s', (_name, body) => {
    expect(() => parseKitchenDashboard(body)).toThrow('Unexpected response from the server.');
  });
});
