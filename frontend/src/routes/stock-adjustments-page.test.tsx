import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockApi, OWNER, signedInAs } from '../test/mock-api';
import { renderRoute } from '../test/render-route';

const FLOUR_ID = 'i-1';
const ingredient = (overrides: Record<string, unknown>) => ({
  id: FLOUR_ID,
  name: 'Flour',
  unit: 'G',
  stockQuantity: '500.000',
  minimumStock: '1000.000',
  stockStatus: 'LOW_STOCK',
  isArchived: false,
  unitLocked: true,
  createdAt: '2026-12-07T09:00:00.000Z',
  updatedAt: '2026-12-07T09:00:00.000Z',
  ...overrides,
});
const ARCHIVED = ingredient({ id: 'i-9', name: 'Old Spice', isArchived: true });
const summary = (overrides: Record<string, unknown> = {}) => ({
  id: FLOUR_ID,
  name: 'Flour',
  unit: 'G',
  stockQuantity: '500.000',
  minimumStock: '1000.000',
  stockStatus: 'LOW_STOCK',
  isArchived: false,
  stockVersion: '4',
  ...overrides,
});
const movement = (overrides: Record<string, unknown> = {}) => ({
  id: 'm-1',
  ingredientId: FLOUR_ID,
  ingredientName: 'Flour',
  unit: 'G',
  type: 'STOCK_IN',
  quantityDelta: '2500.000',
  balanceAfter: '3000.000',
  reason: null,
  orderId: null,
  actor: { id: 'u-owner', fullName: 'Ayesha Khan' },
  createdAt: '2026-12-13T09:00:00.000000Z',
  ...overrides,
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Call {
  key: string;
  body: unknown;
}
function api(post: (init: RequestInit | undefined) => { status: number; body?: unknown }) {
  const calls: Call[] = [];
  let gets = 0;
  const fetchMock = mockApi({
    ...signedInAs(OWNER),
    'GET /ingredients': () => ({ status: 200, body: { ingredients: [ingredient({}), ARCHIVED] } }),
    'GET /inventory/movements': () => {
      gets += 1;
      return { status: 200, body: { movements: [], nextCursor: null, ingredient: summary() } };
    },
    'POST /inventory/adjustments': (init) => {
      calls.push({
        key: (init?.headers as Record<string, string>)['Idempotency-Key'] ?? '',
        body: JSON.parse((init?.body as string | undefined) ?? 'null'),
      });
      return post(init);
    },
  });
  return { fetchMock, calls, gets: () => gets };
}

async function chooseFlour() {
  renderRoute('/owner/inventory/adjustments');
  const select = await screen.findByLabelText('Ingredient');
  expect(within(select).queryByText('Old Spice')).not.toBeInTheDocument();
  fireEvent.change(select, { target: { value: FLOUR_ID } });
  expect(await screen.findByText('500 g')).toBeInTheDocument();
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Stock In & Adjustments page (F08)', () => {
  it('stock in: exact kg preview, sends the Idempotency-Key header with expected stock and version', async () => {
    const { calls } = api(() => ({
      status: 201,
      body: {
        replayed: false,
        movement: movement(),
        ingredient: summary({ stockQuantity: '3000.000', stockVersion: '5', stockStatus: 'HEALTHY' }),
      },
    }));
    await chooseFlour();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '2.5' } });
    fireEvent.change(screen.getByLabelText('Amount unit'), { target: { value: 'kg' } });
    expect(screen.getByText('3,000 g')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save stock in' }));
    expect(await screen.findByText(/Saved: Stock in 2,500 g/)).toBeInTheDocument();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.key).toMatch(UUID);
    expect(calls[0]?.body).toEqual({
      ingredientId: FLOUR_ID,
      type: 'STOCK_IN',
      quantity: '2500',
      expectedStock: '500.000',
      expectedStockVersion: '4',
    });
  });

  it('waste needs a reason and cannot exceed the stock; count correction cannot equal the stock', async () => {
    api(() => ({ status: 500 }));
    await chooseFlour();
    fireEvent.click(screen.getByRole('tab', { name: 'Waste' }));
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '600' } });
    expect(screen.getByText('Only 500 g in stock.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '50' } });
    expect(screen.getByText('Enter a reason.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save waste' })).toBeDisabled();
    fireEvent.click(screen.getByRole('tab', { name: 'Count correction' }));
    fireEvent.change(screen.getByLabelText('Counted stock'), { target: { value: '500' } });
    expect(screen.getByText('The counted amount equals the current stock.')).toBeInTheDocument();
  });

  it('prevents duplicate clicks: two quick submits send one request', async () => {
    let release: (() => void) | undefined;
    const calls: unknown[] = [];
    const base = api(() => ({ status: 201 }));
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') {
          calls.push(init.body);
          return new Promise<Response>((resolve) => {
            release = () => {
              resolve(
                new Response(JSON.stringify({ replayed: false, movement: movement(), ingredient: summary() }), {
                  status: 201,
                  headers: { 'Content-Type': 'application/json' },
                }),
              );
            };
          });
        }
        return base.fetchMock(input, init);
      }),
    );
    await chooseFlour();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '10' } });
    const button = screen.getByRole('button', { name: 'Save stock in' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => {
      expect(release).toBeDefined();
    });
    expect(calls).toHaveLength(1);
    release?.();
    expect(await screen.findByText(/Saved:/)).toBeInTheDocument();
  });

  it('unknown outcome (network failure): keeps the key, no automatic resubmit, "Retry safely" reuses key and payload', async () => {
    let attempt = 0;
    const { calls } = api(() => {
      attempt += 1;
      if (attempt === 1) throw new TypeError('network down');
      return {
        status: 200,
        body: {
          replayed: true,
          movement: movement({ quantityDelta: '10.000', balanceAfter: '510.000' }),
          ingredient: summary(),
        },
      };
    });
    await chooseFlour();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save stock in' }));
    const alert = await screen.findByText(/could not confirm whether this was saved/);
    expect(alert).toBeInTheDocument();
    expect(calls).toHaveLength(1);
    expect(screen.getByLabelText('Amount')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Retry safely/ }));
    expect(await screen.findByText(/Already saved earlier/)).toBeInTheDocument();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.key).toBe(calls[0]?.key);
    expect(calls[1]?.body).toEqual(calls[0]?.body);
  });

  it('stale stock (409): shows the conflict, reloads the authoritative stock and does not resubmit', async () => {
    const tracker = api(() => ({
      status: 409,
      body: { message: 'The stock changed since you loaded it. Review the current stock and try again.' },
    }));
    await chooseFlour();
    const before = tracker.gets();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save stock in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /stock changed .* review it before entering a new change/i,
    );
    await waitFor(() => {
      expect(tracker.gets()).toBeGreaterThan(before);
    });
    expect(tracker.calls).toHaveLength(1);
    // A new submission after review gets a NEW key.
    fireEvent.click(screen.getByRole('button', { name: 'Save stock in' }));
    await waitFor(() => {
      expect(tracker.calls).toHaveLength(2);
    });
    expect(tracker.calls[1]?.key).not.toBe(tracker.calls[0]?.key);
  });
});
