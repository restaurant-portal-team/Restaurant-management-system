import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockApi, OWNER, signedInAs } from '../test/mock-api';
import { renderRoute } from '../test/render-route';

const movement = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  ingredientId: 'i-1',
  ingredientName: 'Flour',
  unit: 'G',
  type: 'STOCK_IN',
  quantityDelta: '250.000',
  balanceAfter: '750.000',
  reason: null,
  orderId: null,
  actor: { id: 'u-owner', fullName: 'Ayesha Khan' },
  createdAt: '2026-12-13T09:00:00.123456Z',
  ...overrides,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Stock History page (F08)', () => {
  it('lists movements newest first, loads more with the cursor, and filters by type', async () => {
    const urls: string[] = [];
    mockApi({
      ...signedInAs(OWNER),
      'GET /ingredients': () => ({ status: 200, body: { ingredients: [] } }),
      'GET /inventory/movements': () => ({ status: 200, body: {} }),
    });
    const base = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith('/inventory/movements')) {
          urls.push(url.search);
          const page = url.searchParams.get('cursor')
            ? {
                movements: [
                  movement('m-2', {
                    type: 'WASTE',
                    quantityDelta: '-12.000',
                    balanceAfter: '500.000',
                    reason: 'spilled',
                  }),
                ],
                nextCursor: null,
                ingredient: null,
              }
            : { movements: [movement('m-1')], nextCursor: 'CURSOR1', ingredient: null };
          return Promise.resolve(
            new Response(JSON.stringify(page), { status: 200, headers: { 'Content-Type': 'application/json' } }),
          );
        }
        return base(input, init);
      }),
    );
    renderRoute('/owner/inventory/history');
    const table = await screen.findByRole('table', { name: 'Stock movements' });
    expect(within(table).getByText('+250 g')).toBeInTheDocument();
    expect(within(table).getByText('Ayesha Khan')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await within(table).findByText('-12 g')).toBeInTheDocument();
    expect(within(table).getByText('spilled')).toBeInTheDocument();
    expect(urls.some((u) => u.includes('cursor=CURSOR1'))).toBe(true);
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'WASTE' } });
    await waitFor(() => {
      expect(urls.some((u) => u.includes('type=WASTE'))).toBe(true);
    });
  });

  it('shows an empty state and a retryable error state', async () => {
    let calls = 0;
    mockApi({
      ...signedInAs(OWNER),
      'GET /ingredients': () => ({ status: 200, body: { ingredients: [] } }),
      'GET /inventory/movements': () => {
        calls += 1;
        return calls === 1
          ? { status: 500, body: { message: 'Internal server error' } }
          : { status: 200, body: { movements: [], nextCursor: null, ingredient: null } };
      },
    });
    renderRoute('/owner/inventory/history');
    expect(await screen.findByText('Stock history could not be loaded')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'No stock movements yet' })).toBeInTheDocument();
  });
});
