import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app/router';
import { cancelReasonError } from '../features/orders/cancel-reason';
import { mockApi, OWNER, signedInAs } from '../test/mock-api';

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const summary = (status: string) => ({
  id: 'o-331',
  orderNumber: 331,
  status,
  paymentStatus: 'UNPAID',
  table: { number: 2, label: 'Window' },
  itemCount: 2,
  subtotal: '2401.00',
  createdAt: ago(30),
});
function detail(status: string, cancelReason: string | null = null) {
  const timeline: { status: string; at: string; by: string | null }[] = [{ status: 'PENDING', at: ago(30), by: null }];
  if (status === 'PREPARING') timeline.push({ status: 'PREPARING', at: ago(1), by: 'Kitchen Test' });
  if (status === 'CANCELLED') timeline.push({ status: 'CANCELLED', at: ago(0), by: 'Ayesha Khan' });
  return {
    ...summary(status),
    items: [{ name: 'Pizza', quantity: 2, unitPrice: '1200.50', lineTotal: '2401.00', instructions: null }],
    timeline,
    cancelReason,
  };
}
type Fetch = ReturnType<typeof mockApi>;
const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : input.toString());
const posts = (calls: Fetch) => calls.mock.calls.filter(([, init]) => init?.method === 'POST');
const ordersReads = (calls: Fetch) =>
  calls.mock.calls.filter(([url, init]) => (init?.method ?? 'GET') === 'GET' && /\/orders(\?|$)/.test(urlOf(url)))
    .length;

function setup(cancel: () => { status: number; body?: unknown }, initial = 'PENDING') {
  let current = detail(initial);
  const calls = mockApi({
    ...signedInAs(OWNER),
    'GET /orders': () => ({ status: 200, body: { orders: [summary(current.status)], nextCursor: null } }),
    'GET /orders/o-331': () => ({ status: 200, body: current }),
    'POST /orders/o-331/cancel': () => {
      const result = cancel();
      if (result.status === 200) current = detail('CANCELLED', 'Guest left');
      if (result.status === 409) current = detail('PREPARING');
      return result;
    },
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={createMemoryRouter(routes, { initialEntries: ['/owner/orders'] })} />
    </QueryClientProvider>,
  );
  return calls;
}

async function openDialog() {
  fireEvent.click(await screen.findByRole('button', { name: 'View order #331' }));
  const dialog = screen.getByRole('dialog', { name: 'Order #331' });
  await within(dialog).findByText('Placed by the guest');
  return dialog;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('cancelReasonError (mirrors the server)', () => {
  it('accepts 3-300 characters after trimming, rejects control characters', () => {
    expect(cancelReasonError('abc')).toBeNull();
    expect(cancelReasonError('  ab  ')).toMatch(/at least 3/);
    expect(cancelReasonError('a\nbcd')).toMatch(/line breaks/);
    expect(cancelReasonError('x'.repeat(301))).toMatch(/at most 300/);
    expect(cancelReasonError('\u{1F600}'.repeat(300))).toBeNull();
  });
});

describe('Owner order cancellation (F21)', () => {
  it('only a PENDING order offers "Cancel order"', async () => {
    setup(() => ({ status: 200 }), 'SERVED');
    fireEvent.click(await screen.findByRole('button', { name: 'View order #331' }));
    const dialog = screen.getByRole('dialog', { name: 'Order #331' });
    await within(dialog).findByText('Placed by the guest');
    expect(within(dialog).queryByRole('button', { name: 'Cancel order' })).toBeNull();
  });

  it('needs an explicit confirmation and a valid reason; "Keep order" sends nothing', async () => {
    const calls = setup(() => ({ status: 200 }));
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel order' }));
    const reason = within(dialog).getByLabelText('Reason');
    await waitFor(() => {
      expect(reason).toHaveFocus();
    });
    fireEvent.change(reason, { target: { value: ' ab ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm cancellation' }));
    expect(within(dialog).getByText('Enter a reason of at least 3 characters.')).toBeInTheDocument();
    expect(reason).toHaveAttribute('aria-invalid', 'true');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep order' }));
    expect(within(dialog).getByRole('button', { name: 'Cancel order' })).toBeInTheDocument();
    expect(posts(calls)).toHaveLength(0);
  });

  it('sends the normalised reason once (double click), shows the result and refreshes the order and lists', async () => {
    const calls = setup(() => ({ status: 200, body: { order: detail('CANCELLED', 'Guest left'), replayed: false } }));
    const dialog = await openDialog();
    const listReadsBefore = ordersReads(calls);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel order' }));
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: '  Guest   left ' } });
    const confirm = within(dialog).getByRole('button', { name: 'Confirm cancellation' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(await within(dialog).findByText('Order #331 was cancelled.')).toBeInTheDocument();
    expect(posts(calls)).toHaveLength(1);
    const [, init] = posts(calls)[0] ?? [];
    expect(JSON.parse(typeof init?.body === 'string' ? init.body : '')).toEqual({ reason: 'Guest left' });
    expect(await within(dialog).findByText('Reason: Guest left')).toBeInTheDocument();
    expect(within(dialog).getByText('Cancelled · Ayesha Khan')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Cancel order' })).toBeNull();
    await waitFor(() => {
      expect(ordersReads(calls)).toBeGreaterThan(listReadsBefore);
    });
  });

  it('a conflict (kitchen accepted it meanwhile) is explained and the order is re-read', async () => {
    setup(() => ({
      status: 409,
      body: { statusCode: 409, message: 'Order #331 has already been accepted by the kitchen and can no longer be cancelled.' },
    }));
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel order' }));
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: 'Guest left' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm cancellation' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/already been accepted by the kitchen/);
    expect(await within(dialog).findByText('Accepted by the kitchen · Kitchen Test')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Cancel order' })).toBeNull();
    expect(within(dialog).getByRole('alert')).toBeInTheDocument();
  });

  it('an unknown outcome (server error) asks the owner to check the reloaded status before trying again', async () => {
    setup(() => ({ status: 503, body: { statusCode: 503, message: 'busy' } }));
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel order' }));
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: 'Guest left' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm cancellation' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/could not confirm the cancellation/);
    expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
