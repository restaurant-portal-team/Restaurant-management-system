import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cart } from '../features/orders/cart-store';
import { mockApi } from '../test/mock-api';
import { renderRoute } from '../test/render-route';

const TOKEN = 'Qr0_-'.padEnd(43, 'a');
const MENU = {
  categories: [
    {
      id: 'c-1',
      name: 'Pizza',
      items: [
        { id: 'm-1', name: 'Chicken Pizza', description: 'Mozzarella and tikka', price: '1200.50' },
        { id: 'm-2', name: 'Veg Pizza', description: null, price: '900.00' },
      ],
    },
    { id: 'c-2', name: 'Karahi', items: [{ id: 'm-3', name: 'Chicken Karahi', description: null, price: '1800.00' }] },
  ],
};
const ORDER = {
  orderNumber: 101,
  status: 'PENDING',
  table: { number: 7, label: 'Window' },
  items: [
    { name: 'Chicken Pizza', unitPrice: '1200.50', quantity: 2, instructions: 'less spicy', lineTotal: '2401.00' },
  ],
  subtotal: '2401.00',
  createdAt: '2026-12-21T12:00:00.000Z',
};
const urlOf = (input: unknown): string =>
  input instanceof Request ? input.url : input instanceof URL ? input.href : typeof input === 'string' ? input : '';
const bodyOf = (init: RequestInit | undefined): Record<string, unknown> =>
  JSON.parse((init?.body as string | undefined) ?? 'null') as Record<string, unknown>;

function api(
  options: {
    menu?: unknown;
    table?: number;
    place?: (init: RequestInit | undefined) => { status: number; body?: unknown };
  } = {},
) {
  return mockApi({
    'GET /menu': () => ({ status: 200, body: options.menu ?? MENU }),
    'POST /orders/verify-table': () =>
      options.table === 404
        ? {
            status: 404,
            body: { message: 'This table link is not valid any more. Please scan the QR code on your table again.' },
          }
        : { status: 200, body: { table: { number: 7, label: 'Window' } } },
    ...(options.place ? { 'POST /orders': options.place } : {}),
  });
}

beforeEach(() => {
  sessionStorage.clear();
  cart.reload();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('F11 customer menu', () => {
  it('opens from the QR link, verifies the table, removes the token from the URL and shows dishes by category', async () => {
    const calls = api();
    renderRoute(`/menu#table=${TOKEN}`);
    expect(await screen.findByText('Table 7 · Window')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Pizza' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 3, name: 'Chicken Pizza' })).toBeInTheDocument();
    expect(screen.getByText('Rs 1,200.50')).toBeInTheDocument();
    expect(within(screen.getByRole('navigation', { name: 'Menu categories' })).getAllByRole('button')).toHaveLength(2);
    expect(cart.get().tableToken).toBe(TOKEN);
    const verify = calls.mock.calls.find(([url]) => urlOf(url).endsWith('/orders/verify-table'));
    expect(bodyOf(verify?.[1])).toEqual({ tableToken: TOKEN });
    for (const [url] of calls.mock.calls) expect(urlOf(url)).not.toContain(TOKEN);
  });

  it('adds dishes with a stepper, announces changes and shows the cart bar with an estimate', async () => {
    api();
    renderRoute(`/menu#table=${TOKEN}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Chicken Pizza' }));
    expect(screen.getByText('Chicken Pizza added. 1 item in your cart.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'One more Chicken Pizza' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Chicken Karahi' }));
    expect(screen.getByText('Chicken Karahi added. 3 items in your cart.')).toBeInTheDocument();
    const bar = screen.getByRole('link', { name: /View cart/ });
    expect(bar).toHaveTextContent('3');
    expect(bar).toHaveTextContent('Rs 4,201');
    fireEvent.click(screen.getByRole('button', { name: 'One less Chicken Pizza' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Chicken Pizza' }));
    expect(screen.getByRole('button', { name: 'Add Chicken Pizza' })).toHaveFocus();
  });

  it('keeps keyboard focus on the dish when Add turns into the stepper', async () => {
    api();
    renderRoute(`/menu#table=${TOKEN}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Veg Pizza' }));
    expect(screen.getByRole('button', { name: 'One more Veg Pizza' })).toHaveFocus();
  });

  it('without a QR link the menu is browse-only', async () => {
    const calls = api();
    renderRoute('/menu');
    expect(await screen.findByRole('heading', { level: 3, name: 'Chicken Pizza' })).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('Scan the QR code on your table to order');
    expect(screen.queryByRole('button', { name: /^Add / })).not.toBeInTheDocument();
    expect(calls.mock.calls.some(([url]) => urlOf(url).includes('verify-table'))).toBe(false);
  });

  it('a malformed table link never falls back to a previously stored table', async () => {
    api();
    cart.setTable(TOKEN);
    renderRoute('/menu#table=too-short');
    expect(await screen.findByRole('alert')).toHaveTextContent('Please scan the QR code on your table again');
    expect(cart.get().tableToken).toBeNull();
    expect(screen.queryByRole('button', { name: /^Add / })).not.toBeInTheDocument();
    expect(screen.queryByText('Table 7 · Window')).not.toBeInTheDocument();
  });

  it('an invalid or rotated table link shows a clear message and forgets the table', async () => {
    api({ table: 404 });
    renderRoute(`/menu#table=${TOKEN}`);
    expect(await screen.findByRole('alert')).toHaveTextContent('Please scan the QR code on your table again');
    await waitFor(() => {
      expect(cart.get().tableToken).toBeNull();
    });
    expect(screen.queryByRole('button', { name: /^Add / })).not.toBeInTheDocument();
  });

  it('shows an empty state when nothing is on the menu', async () => {
    api({ menu: { categories: [] } });
    renderRoute('/menu');
    expect(await screen.findByText('The menu is being prepared')).toBeInTheDocument();
  });

  it('shows an error state with retry when the menu cannot load', async () => {
    let calls = 0;
    mockApi({
      'GET /menu': () => (++calls === 1 ? { status: 503, body: { message: 'Busy' } } : { status: 200, body: MENU }),
    });
    renderRoute('/menu');
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { level: 3, name: 'Chicken Pizza' })).toBeInTheDocument();
  });

  it('renders dish text as plain text (no HTML injection)', async () => {
    api({
      menu: {
        categories: [
          {
            id: 'c',
            name: 'X',
            items: [{ id: 'm', name: '<img src=x onerror=alert(1)>', description: null, price: '1.00' }],
          },
        ],
      },
    });
    renderRoute('/menu');
    expect(await screen.findByRole('heading', { level: 3, name: '<img src=x onerror=alert(1)>' })).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
  });
});

describe('F11 cart and order placement', () => {
  async function cartWithPizza() {
    cart.setTable(TOKEN);
    cart.add({ id: 'm-1', name: 'Chicken Pizza', price: '1200.50' });
    cart.add({ id: 'm-1', name: 'Chicken Pizza', price: '1200.50' });
    renderRoute('/cart');
    return screen.findByRole('button', { name: 'Place order' });
  }

  it('places the order with ids, quantities and notes only, then shows the server confirmation', async () => {
    let sent: Record<string, unknown> = {};
    api({
      place: (init) => {
        sent = bodyOf(init);
        return { status: 201, body: { order: ORDER, replayed: false } };
      },
    });
    const button = await cartWithPizza();
    await waitFor(() => {
      expect(button).toBeEnabled();
    });
    fireEvent.change(screen.getByLabelText('Note for Chicken Pizza (optional)'), {
      target: { value: '  less spicy ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Place order' }));

    const heading = await screen.findByRole('heading', { level: 2, name: 'Order #101 placed' });
    expect(heading).toHaveFocus();
    expect(screen.getByText('2 × Chicken Pizza')).toBeInTheDocument();
    expect(screen.getByText('Note: less spicy')).toBeInTheDocument();
    expect(sent).toEqual({
      tableToken: TOKEN,
      trackingToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) as unknown,
      items: [{ menuItemId: 'm-1', quantity: 2, instructions: 'less spicy' }],
    });
    expect(JSON.stringify(sent)).not.toMatch(/price|total|tableId|status/i);
    expect(cart.get().lines).toEqual([]);
  });

  it('D5: a network failure keeps the cart and the retry reuses the same tracking token', async () => {
    const tokens: unknown[] = [];
    let attempt = 0;
    const fetchMock = api({
      place: (init) => {
        tokens.push(bodyOf(init)['trackingToken']);
        return { status: 201, body: { order: ORDER, replayed: true } };
      },
    });
    const real = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((input, init) => {
      if (urlOf(input).endsWith('/orders') && attempt++ === 0) {
        tokens.push(bodyOf(init)['trackingToken']);
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return real ? real(input, init) : Promise.reject(new Error('no mock'));
    });
    const button = await cartWithPizza();
    await waitFor(() => {
      expect(button).toBeEnabled();
    });
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('it will not be placed twice');
    expect(cart.get().lines).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Place order' }));
    expect(await screen.findByRole('heading', { name: 'Order #101 placed' })).toBeInTheDocument();
    expect(tokens).toHaveLength(2);
    expect(tokens[0]).toBe(tokens[1]);
  });

  it('flags dishes that left the menu and blocks ordering until they are removed', async () => {
    api({
      menu: {
        categories: [{ id: 'c', name: 'X', items: [{ id: 'm-9', name: 'Other', description: null, price: '1.00' }] }],
      },
    });
    const button = await cartWithPizza();
    expect(await screen.findByText('No longer available - please remove it.')).toBeInTheDocument();
    expect(button).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Chicken Pizza from cart' }));
    expect(await screen.findByText('Your cart is empty')).toBeInTheDocument();
  });

  it('moves focus to the order summary when a line is removed', async () => {
    api();
    cart.setTable(TOKEN);
    cart.add({ id: 'm-1', name: 'Chicken Pizza', price: '1200.50' });
    cart.add({ id: 'm-2', name: 'Veg Pizza', price: '900.00' });
    renderRoute('/cart');
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Veg Pizza from cart' }));
    expect(screen.getByRole('heading', { name: 'Order summary' })).toHaveFocus();
  });

  it('shows the server message on 409 and refreshes the menu', async () => {
    const calls = api({
      place: () => ({
        status: 409,
        body: { message: 'One or more dishes are no longer available. Please review your cart.' },
      }),
    });
    const button = await cartWithPizza();
    await waitFor(() => {
      expect(button).toBeEnabled();
    });
    const menuCalls = () => calls.mock.calls.filter(([url]) => urlOf(url).endsWith('/menu')).length;
    const before = menuCalls();
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer available');
    await waitFor(() => {
      expect(menuCalls()).toBeGreaterThan(before);
    });
  });

  it('shows how to start when there is no table or the cart is empty', async () => {
    api();
    renderRoute('/cart');
    expect(await screen.findByText('Scan your table to order')).toBeInTheDocument();
  });
});
