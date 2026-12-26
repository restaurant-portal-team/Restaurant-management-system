import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../app/router';
import { parseDiscount } from '../features/billing/billing-api';
import { ORDERS_POLL_MS } from '../features/orders/use-order-views';
import { COOK, mockApi, OWNER, signedInAs } from '../test/mock-api';

const REASON = '<img src=x onerror=alert(1)>';
type Fetch = ReturnType<typeof mockApi>;
interface Payment {
  discount: string;
  discountReason: string | null;
  total: string;
}
const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : input.toString());
const billingCalls = (calls: Fetch) =>
  calls.mock.calls.map(([url]) => urlOf(url)).filter((url) => url.includes('/billing/'));
const payments = (calls: Fetch) =>
  calls.mock.calls
    .filter(([url]) => urlOf(url).endsWith('/payments'))
    .map(([, init]) => JSON.parse(init?.body as string) as object);

function order(n: number, payment: Payment | null = null) {
  return {
    id: `o-${String(n)}`,
    orderNumber: n,
    paymentStatus: payment === null ? 'UNPAID' : 'PAID',
    table: { number: 2, label: 'Window' },
    itemCount: 2,
    subtotal: '2401.00',
    servedAt: '2026-12-24T06:00:00.000Z',
    payment: payment === null ? null : { ...payment, paidAt: '2026-12-24T07:00:00.000Z' },
  };
}
function bill(n: number, payment: Payment | null = null) {
  return {
    ...order(n),
    status: 'SERVED',
    paymentStatus: payment === null ? 'UNPAID' : 'PAID',
    payable: payment === null,
    createdAt: '2026-12-24T05:00:00.000Z',
    items: [{ name: 'Pizza', quantity: 2, unitPrice: '1200.50', lineTotal: '2401.00' }],
    payment:
      payment === null
        ? null
        : { method: 'CASH', recordedBy: 'Ayesha Khan', paidAt: '2026-12-24T07:00:00.000Z', ...payment },
  };
}

/** A tiny server: one unpaid order that becomes paid. `answer` can replace the payment response. */
function server(answer?: () => { status: number; body?: unknown } | null) {
  let paid: Payment | null = null;
  const calls = mockApi({
    ...signedInAs(OWNER),
    'GET /billing/orders': () => {
      const wantsPaid = billingCalls(calls).at(-1)?.includes('payment=PAID') === true;
      const orders = wantsPaid === (paid !== null) ? [order(331, paid)] : [];
      return { status: 200, body: { orders, nextCursor: null } };
    },
    'GET /orders/o-331/bill': () => ({ status: 200, body: bill(331, paid) }),
    'POST /orders/o-331/payments': (init) => {
      const other = answer?.() ?? null;
      if (other !== null) return other;
      const input = JSON.parse(init?.body as string) as { discount?: string; discountReason?: string };
      const amounts = parseDiscount(input.discount ?? '', '2401.00');
      if (!amounts.ok) return { status: 400, body: { message: amounts.error } };
      paid = { discount: amounts.discount, discountReason: input.discountReason ?? null, total: amounts.total };
      return { status: 200, body: { bill: bill(331, paid), replayed: false } };
    },
  });
  return calls;
}

function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={createMemoryRouter(routes, { initialEntries: ['/owner/billing'] })} />
    </QueryClientProvider>,
  );
}
async function openBill() {
  open();
  const button = await screen.findByRole('button', { name: 'Open bill for order #331' });
  button.focus();
  fireEvent.click(button);
  const dialog = within(screen.getByRole('dialog', { name: 'Bill for order #331' }));
  await dialog.findByRole('button', { name: 'Take cash payment' });
  return dialog;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('parseDiscount', () => {
  it.each([
    ['', '0.00', '2401.00'],
    ['100', '100.00', '2301.00'],
    ['1,000.5', '1000.50', '1400.50'],
    ['0.01', '0.01', '2400.99'],
    ['2401', '2401.00', '0.00'],
  ])('%j -> discount %s, total %s', (raw, discount, total) => {
    expect(parseDiscount(raw, '2401.00')).toEqual({ ok: true, discount, total });
  });
  it.each(['2401.01', '-1', '1.005', 'abc', '1e3'])('%j is refused', (raw) => {
    expect(parseDiscount(raw, '2401.00').ok).toBe(false);
  });
});

describe('Billing page (F16)', () => {
  it('lists served unpaid orders and switches to paid ones', async () => {
    const calls = server();
    open();
    const table = await screen.findByRole('table');
    for (const text of ['#331', 'Table 2 · Window', 'Rs 2,401']) {
      expect(within(table).getByText(text)).toBeInTheDocument();
    }
    expect(screen.getByRole('button', { name: 'To pay' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Paid' }));
    expect(await screen.findByText('No paid orders yet')).toBeInTheDocument();
    expect(billingCalls(calls)[0]).toMatch(/\/billing\/orders\?payment=UNPAID$/);
    expect(billingCalls(calls).at(-1)).toMatch(/\?payment=PAID$/);
  });

  it('records a payment only after the confirm step, then shows the receipt and frees the list', async () => {
    const print = vi.fn();
    vi.stubGlobal('print', print);
    const calls = server();
    const dialog = await openBill();
    expect(dialog.getByText('Rs 1,200.50 each')).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: 'Take cash payment' }));
    expect(dialog.getByText('Cash to collect')).toBeInTheDocument();
    expect(dialog.getByText('Rs 2,401')).toBeInTheDocument();
    expect(payments(calls)).toHaveLength(0);

    const confirm = dialog.getByRole('button', { name: 'Confirm cash payment' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(await dialog.findByText('Payment of Rs 2,401 recorded.')).toBeInTheDocument();
    expect(payments(calls)).toEqual([{}]);
    expect(dialog.getByText(/Recorded by Ayesha Khan/)).toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: /payment/i })).not.toBeInTheDocument();

    fireEvent.click(dialog.getByRole('button', { name: 'Print receipt' }));
    expect(print).toHaveBeenCalledTimes(1);
    const receipt = document.querySelector('body > .print-receipt');
    expect(receipt).toHaveTextContent('Order #331');
    expect(receipt).toHaveTextContent('Total paid (cash)Rs 2,401');
    expect(receipt).toHaveTextContent('not a tax invoice');

    fireEvent.click(dialog.getByText('Close'));
    expect(await screen.findByText('Nothing to pay')).toBeInTheDocument();
    expect(document.querySelector('.print-receipt')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Orders to pay' })).toHaveFocus();
  });

  it('discount: live total, reason required, only discount and reason are sent, reason shown as text', async () => {
    const calls = server();
    const dialog = await openBill();
    const amount = dialog.getByLabelText('Discount in rupees (optional)');
    const submit = dialog.getByRole('button', { name: 'Take cash payment' });
    fireEvent.change(amount, { target: { value: '5000' } });
    fireEvent.click(submit);
    expect(dialog.getByText('The discount cannot be more than the bill.')).toBeInTheDocument();
    fireEvent.change(amount, { target: { value: '100.50' } });
    expect(dialog.getByText('Rs 2,300.50')).toBeInTheDocument();
    fireEvent.click(submit);
    expect(dialog.getByText('Enter a reason for the discount.')).toBeInTheDocument();
    expect(payments(calls)).toHaveLength(0);
    fireEvent.change(dialog.getByLabelText('Reason for the discount'), { target: { value: ` ${REASON} ` } });
    fireEvent.click(submit);
    expect(dialog.getByText('Rs 2,300.50')).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm cash payment' }));
    expect(await dialog.findByText(`Discount reason: ${REASON}`)).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
    expect(payments(calls)).toEqual([{ discount: '100.50', discountReason: REASON }]);
  });

  it('Back returns to the bill without a payment', async () => {
    const calls = server();
    const dialog = await openBill();
    fireEvent.click(dialog.getByRole('button', { name: 'Take cash payment' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Back' }));
    expect(dialog.getByRole('button', { name: 'Take cash payment' })).toBeInTheDocument();
    expect(payments(calls)).toHaveLength(0);
  });

  it('an unknown outcome stays on the confirm step and can be retried safely', async () => {
    let first = true;
    const calls = server(() => {
      if (!first) return null;
      first = false;
      return { status: 500 };
    });
    const dialog = await openBill();
    fireEvent.click(dialog.getByRole('button', { name: 'Take cash payment' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm cash payment' }));
    expect(await dialog.findByText(/We could not confirm the payment/)).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm cash payment' }));
    expect(await dialog.findByText('Payment of Rs 2,401 recorded.')).toBeInTheDocument();
    expect(payments(calls)).toHaveLength(2);
  });

  it('an order paid elsewhere shows the server message, not a success', async () => {
    const message = 'Order #331 is already paid. No second payment was recorded.';
    server(() => ({ status: 409, body: { message } }));
    const dialog = await openBill();
    fireEvent.click(dialog.getByRole('button', { name: 'Take cash payment' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm cash payment' }));
    expect(await dialog.findByText(message)).toBeInTheDocument();
    expect(dialog.queryByText(/recorded\.$/, { selector: '[role=status]' })).not.toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Confirm cash payment' })).not.toBeInTheDocument();
  });

  it('first-load error can be retried, a failed refresh keeps the list, and the list is polled', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let result: { status: number; body?: unknown } = { status: 500 };
    const calls = mockApi({ ...signedInAs(OWNER), 'GET /billing/orders': () => result });
    open();
    expect(await screen.findByText('Orders could not be loaded')).toBeInTheDocument();
    result = { status: 200, body: { orders: [order(331)], nextCursor: null } };
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('#331')).toBeInTheDocument();
    const before = billingCalls(calls).length;
    result = { status: 500 };
    await act(() => vi.advanceTimersByTimeAsync(ORDERS_POLL_MS));
    expect(billingCalls(calls)).toHaveLength(before + 1);
    expect(await screen.findByText(/Showing the last loaded orders/)).toBeInTheDocument();
    expect(screen.getByText('#331')).toBeInTheDocument();
  });

  it('kitchen staff never reach the page or its data', async () => {
    const calls = mockApi(signedInAs(COOK));
    open();
    await waitFor(() => {
      expect(calls).toHaveBeenCalled();
    });
    await new Promise((done) => setTimeout(done, 50));
    expect(billingCalls(calls)).toHaveLength(0);
    expect(screen.queryByRole('heading', { name: 'Billing' })).not.toBeInTheDocument();
  });

  it('the print stylesheet hides everything except the receipt', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/features/billing/receipt.css'), 'utf8');
    expect(css.slice(0, css.indexOf('@media print'))).toMatch(/\.print-receipt\s*\{\s*display: none/);
    expect(css).toMatch(/> \*:not\(\.print-receipt\)\s*\{\s*display: none !important/);
  });
});
