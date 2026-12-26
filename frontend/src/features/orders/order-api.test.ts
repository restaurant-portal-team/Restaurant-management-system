import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockApi } from '../../test/mock-api';
import {
  fetchPublicMenu,
  newTrackingToken,
  parsePlacedOrder,
  placeOrder,
  TOKEN_PATTERN,
  verifyTable,
} from './order-api';

const urlOf = (input: unknown): string =>
  input instanceof Request ? input.url : input instanceof URL ? input.href : typeof input === 'string' ? input : '';

const order = {
  orderNumber: 101,
  status: 'PENDING',
  table: { number: 4, label: null },
  items: [{ name: 'Pizza', unitPrice: '1200.50', quantity: 2, instructions: null, lineTotal: '2401.00' }],
  subtotal: '2401.00',
  createdAt: '2026-12-21T12:00:00.000Z',
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('F11 order API', () => {
  it('creates canonical 43-character tracking tokens that differ each time', () => {
    const tokens = new Set(Array.from({ length: 50 }, newTrackingToken));
    expect(tokens.size).toBe(50);
    for (const token of tokens) expect(token).toMatch(TOKEN_PATTERN);
  });

  it('parses the public menu strictly', async () => {
    mockApi({
      'GET /menu': () => ({
        status: 200,
        body: {
          categories: [{ id: 'c', name: 'Pizza', items: [{ id: 'm', name: 'P', description: null, price: '10.00' }] }],
        },
      }),
    });
    await expect(fetchPublicMenu()).resolves.toHaveLength(1);
    mockApi({
      'GET /menu': () => ({
        status: 200,
        body: {
          categories: [{ id: 'c', name: 'Pizza', items: [{ id: 'm', name: 'P', description: null, price: 10 }] }],
        },
      }),
    });
    await expect(fetchPublicMenu()).rejects.toThrow('Unexpected response from the server.');
  });

  it('sends the table token in the body (never the URL) and only ids/quantities/notes when ordering', async () => {
    const calls = mockApi({
      'POST /orders/verify-table': () => ({ status: 200, body: { table: { number: 4, label: 'Patio' } } }),
      'POST /orders': () => ({ status: 201, body: { order, replayed: false } }),
    });
    const token = 'T'.repeat(43);
    await expect(verifyTable(token)).resolves.toEqual({ number: 4, label: 'Patio' });
    const input = { tableToken: token, trackingToken: 'R'.repeat(43), items: [{ menuItemId: 'm', quantity: 2 }] };
    await expect(placeOrder(input)).resolves.toEqual({ order, replayed: false });
    for (const [url] of calls.mock.calls) expect(urlOf(url)).not.toContain(token);
    expect(JSON.parse((calls.mock.calls[1]?.[1]?.body as string | undefined) ?? 'null')).toEqual(input);
  });

  it('rejects malformed order responses', () => {
    expect(() => parsePlacedOrder({ ...order, subtotal: '1' })).toThrow();
    expect(() => parsePlacedOrder({ ...order, items: [{ ...order.items[0], quantity: '2' }] })).toThrow();
    expect(() => parsePlacedOrder({ ...order, table: { number: 1.5, label: null } })).toThrow();
    expect(parsePlacedOrder(order)).toEqual(order);
  });
});
