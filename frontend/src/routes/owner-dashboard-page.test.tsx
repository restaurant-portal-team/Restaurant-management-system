import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app/router';
import { DASHBOARD_POLL_MS } from '../features/dashboard/use-owner-dashboard';
import { COOK, OWNER } from '../test/mock-api';

const metric = <T,>(current: T, previous: T, changePercent: string | null) => ({ current, previous, changePercent });
const win = (from: string, to: string) => ({ from, to, start: `${from}T00:00:00.000Z`, end: `${to}T00:00:00.000Z` });

function dashboard(over: { key?: string; paidSales?: string } = {}) {
  const key = over.key ?? 'today';
  return {
    generatedAt: '2026-12-25T10:00:00.000Z',
    timezone: 'Asia/Karachi',
    operational: {
      pendingOrders: 2,
      preparingOrders: 1,
      readyOrders: 0,
      servedUnpaidOrders: 3,
      lowStockIngredients: 4,
      outOfStockIngredients: 1,
      unreadStockAlerts: 2,
    },
    period: {
      key,
      ...win('2026-12-25', '2026-12-25'),
      complete: false,
      comparison: { ...win('2026-12-24', '2026-12-24'), basis: 'SAME_ELAPSED_TIME' },
    },
    financial: {
      paidSales: metric(over.paidSales ?? '1000.00', '800.00', '25.0'),
      discounts: metric('50.00', '0.00', null),
      paidOrders: metric(3, 2, '50.0'),
      averagePaidOrderValue: metric('333.33', '400.00', '-16.7'),
      totalOrders: metric(6, 6, '0.0'),
      cancelledOrders: metric(0, 0, null),
    },
    salesChart: {
      kind: key === 'today' ? 'SEVEN_DAY_TREND' : 'SELECTED_PERIOD',
      ...win('2026-12-19', '2026-12-25'),
      days: ['19', '20', '21', '22', '23', '24', '25'].map((d) => ({
        date: `2026-12-${d}`,
        paidSales: d === '25' ? '1000.00' : '0.00',
      })),
    },
    topDishes: [{ rank: 1, name: 'Chicken Karahi', quantity: 7, grossSales: '8400.00' }],
    recentOrders: [
      {
        id: 'o-376',
        orderNumber: 376,
        status: 'SERVED',
        paymentStatus: 'UNPAID',
        table: { number: 4, label: 'Window' },
        itemCount: 3,
        subtotal: '1250.00',
        createdAt: '2026-12-25T08:00:00.000Z',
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

/** Fetch stub: /auth/me answers at once; dashboard requests are answered by `answer`, which may return a promise. */
function stubFetch(answer: (url: URL) => Reply | Promise<Reply>, user: object = OWNER) {
  const dashboardUrls: URL[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace(/^\/api\/v1/, '');
    if (path === '/auth/me') return json({ status: 200, body: user });
    if (path === '/inventory/low-stock/count') return json({ status: 200, body: { activeCount: 0, unreadCount: 0 } });
    if (path === '/dashboard/owner') {
      dashboardUrls.push(url);
      return json(await answer(url));
    }
    return json({ status: 404, body: { message: 'Not Found' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { dashboardUrls };
}

async function open(path = '/owner') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={createMemoryRouter(routes, { initialEntries: [path] })} />
    </QueryClientProvider>,
  );
  await screen.findByRole('main');
}
const main = () => within(screen.getByRole('main'));
/** Waits for the period figures; Rs 1,000 is today's paid sales in the KPI card (the chart table repeats it). */
async function loaded() {
  const card = (await main().findByRole('heading', { name: 'Paid sales' })).closest('section');
  expect(card).toHaveTextContent('Rs 1,000');
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Owner dashboard (F18)', () => {
  it('shows the server figures exactly, separating live counts from period figures', async () => {
    stubFetch(() => ({ status: 200, body: dashboard() }));
    await open();
    expect(await main().findByRole('heading', { level: 1, name: 'Welcome, Ayesha' })).toBeInTheDocument();
    await loaded();

    const live = within(main().getByRole('region', { name: 'Live Restaurant Overview' }));
    expect(live.getByRole('link', { name: /Waiting for kitchen\s*2/ })).toHaveAttribute('href', '/owner/orders');
    expect(live.getByRole('link', { name: /Served, not paid\s*3/ })).toHaveAttribute('href', '/owner/billing');
    expect(live.getByRole('link', { name: /Ingredients low or out\s*5/ })).toHaveAttribute(
      'href',
      '/owner/inventory/alerts',
    );
    expect(live.getByText('1 out of stock · 2 unread alerts')).toBeInTheDocument();

    const sales = within(main().getByRole('region', { name: 'Sales and orders' }));
    expect(sales.getByText('Rs 333.33')).toBeInTheDocument();
    expect(sales.getByText('Up 25.0%')).toBeInTheDocument();
    expect(sales.getByText('Down 16.7%')).toBeInTheDocument();
    expect(sales.getByText('No change')).toBeInTheDocument();
    expect(sales.getAllByText('No comparison available')).toHaveLength(2);
    expect(sales.getByText(/up to the same point in time/)).toBeInTheDocument();

    expect(main().getByRole('heading', { name: 'Seven-day sales trend' })).toBeInTheDocument();
    expect(main().getByText(/a separate trend, not today’s total/)).toBeInTheDocument();
    expect(main().getByRole('columnheader', { name: 'Gross Sales (Before Discounts)' })).toBeInTheDocument();
    expect(main().getByRole('cell', { name: 'Rs 8,400' })).toBeInTheDocument();
    expect(main().getByText('#376')).toBeInTheDocument();
    expect(main().getAllByRole('link', { name: /all orders/i })[0]).toHaveAttribute('href', '/owner/orders');
    expect(main().getByText(/Last updated/)).toBeInTheDocument();
  });

  it('offers the chart as an accessible table with every day, including days without sales', async () => {
    stubFetch(() => ({ status: 200, body: dashboard() }));
    await open();
    const table = await main().findByRole('table', { name: /Paid sales per day/ });
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(8); // header + 7 days
    expect(within(table).getAllByText('Rs 0')).toHaveLength(6);
    expect(main().getByRole('img', { name: /Paid sales per day/ })).toBeInTheDocument();
  });

  it('asks for the selected period and never lets a late answer for the old period replace it', async () => {
    let releaseToday: (reply: Reply) => void = () => undefined;
    const { dashboardUrls } = stubFetch((url) => {
      if (url.searchParams.get('period') === 'today') {
        return new Promise<Reply>((resolve) => {
          releaseToday = resolve;
        });
      }
      return { status: 200, body: dashboard({ key: 'last7', paidSales: '7777.00' }) };
    });
    await open();
    await waitFor(() => {
      expect(dashboardUrls).toHaveLength(1);
    });
    fireEvent.change(await main().findByLabelText('Period'), { target: { value: 'last7' } });
    expect(await main().findByText('Rs 7,777')).toBeInTheDocument();
    expect(dashboardUrls.at(-1)?.searchParams.get('period')).toBe('last7');

    await act(async () => {
      releaseToday({ status: 200, body: dashboard({ paidSales: '1111.00' }) });
      await Promise.resolve();
    });
    expect(main().getByText('Rs 7,777')).toBeInTheDocument();
    expect(main().queryByText('Rs 1,111')).not.toBeInTheDocument();
  });

  it('validates a custom range before asking, then sends exact dates', async () => {
    const { dashboardUrls } = stubFetch(() => ({ status: 200, body: dashboard({ key: 'custom' }) }));
    await open();
    await loaded();
    fireEvent.change(main().getByLabelText('Period'), { target: { value: 'custom' } });
    const before = dashboardUrls.length;
    fireEvent.change(main().getByLabelText('From'), { target: { value: '2026-12-10' } });
    fireEvent.change(main().getByLabelText('To'), { target: { value: '2026-12-01' } });
    fireEvent.click(main().getByRole('button', { name: 'Apply' }));
    expect(await main().findByText('The start date must not be after the end date.')).toBeInTheDocument();
    expect(dashboardUrls).toHaveLength(before);

    fireEvent.change(main().getByLabelText('From'), { target: { value: '2026-01-01' } });
    fireEvent.change(main().getByLabelText('To'), { target: { value: '2026-06-30' } });
    fireEvent.click(main().getByRole('button', { name: 'Apply' }));
    expect(await main().findByText('A custom range can cover at most 92 days.')).toBeInTheDocument();

    fireEvent.change(main().getByLabelText('To'), { target: { value: '2026-01-31' } });
    fireEvent.click(main().getByRole('button', { name: 'Apply' }));
    await waitFor(() => {
      expect(dashboardUrls.at(-1)?.search).toBe('?period=custom&from=2026-01-01&to=2026-01-31');
    });
  });

  it('shows the server message and a retry for a refused request', async () => {
    let status = 400;
    stubFetch(() =>
      status === 400
        ? { status, body: { statusCode: 400, message: 'to must not be in the future.' } }
        : { status: 200, body: dashboard() },
    );
    await open();
    const alert = await main().findByRole('alert');
    expect(within(alert).getByText('Could not load the dashboard')).toBeInTheDocument();
    expect(within(alert).getByText('to must not be in the future.')).toBeInTheDocument();
    status = 200;
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await loaded();
  });

  it('shows a loading state, never placeholder numbers', async () => {
    stubFetch(() => new Promise<Reply>(() => undefined));
    await open();
    expect(await main().findByText('Loading dashboard…')).toBeInTheDocument();
    expect(main().queryByText(/Rs \d/)).not.toBeInTheDocument();
  });

  it('refreshes every 30 s, keeps the last figures on a failed refresh and never overlaps requests', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reply: () => Reply | Promise<Reply> = () => ({ status: 200, body: dashboard() });
    const { dashboardUrls } = stubFetch(() => reply());
    await open();
    await loaded();
    const first = dashboardUrls.length;

    reply = () => ({ status: 200, body: dashboard({ paidSales: '1200.00' }) });
    await act(() => vi.advanceTimersByTimeAsync(DASHBOARD_POLL_MS));
    expect(await main().findByText('Rs 1,200')).toBeInTheDocument();
    expect(dashboardUrls).toHaveLength(first + 1);

    reply = () => ({ status: 403, body: { statusCode: 403, message: 'Forbidden' } });
    await act(() => vi.advanceTimersByTimeAsync(DASHBOARD_POLL_MS));
    expect(await main().findByText(/Could not refresh/)).toBeInTheDocument();
    expect(main().getByText('Rs 1,200')).toBeInTheDocument();

    reply = () => new Promise<Reply>(() => undefined);
    await act(() => vi.advanceTimersByTimeAsync(DASHBOARD_POLL_MS));
    const hanging = dashboardUrls.length;
    await act(() => vi.advanceTimersByTimeAsync(2 * DASHBOARD_POLL_MS));
    expect(dashboardUrls).toHaveLength(hanging);
  });

  it('does not poll while the tab is hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { dashboardUrls } = stubFetch(() => ({ status: 200, body: dashboard() }));
    await open();
    await loaded();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const before = dashboardUrls.length;
    await act(() => vi.advanceTimersByTimeAsync(3 * DASHBOARD_POLL_MS));
    expect(dashboardUrls).toHaveLength(before);
  });

  it('is not reachable for other roles: the kitchen overview never requests owner figures', async () => {
    const { dashboardUrls } = stubFetch(() => ({ status: 200, body: dashboard() }), COOK);
    await open('/kitchen');
    expect(await screen.findByRole('heading', { level: 1, name: 'Welcome, Bilal' })).toBeInTheDocument();
    expect(dashboardUrls).toHaveLength(0);
  });
});
