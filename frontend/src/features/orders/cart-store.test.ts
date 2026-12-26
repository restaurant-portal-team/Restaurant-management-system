import { beforeEach, describe, expect, it } from 'vitest';
import {
  addBlockedReason,
  cart,
  type CartLine,
  estimatedSubtotal,
  parseStoredState,
  STORAGE_KEY,
  totalItems,
} from './cart-store';

const TABLE_A = 'A'.repeat(43);
const TABLE_B = 'B'.repeat(43);
const pizza = { id: 'm-1', name: 'Chicken Pizza', price: '1200.50' };
const karahi = { id: 'm-2', name: 'Karahi', price: '1800.00' };
const line = (id: string, quantity: number): CartLine => ({
  menuItemId: id,
  name: id,
  price: '1.00',
  quantity,
  instructions: '',
});

beforeEach(() => {
  sessionStorage.clear();
  cart.reload();
});

describe('guest cart store (D8)', () => {
  it('adds, increments, decrements and removes lines; estimates the subtotal exactly', () => {
    cart.setTable(TABLE_A);
    cart.add(pizza);
    cart.add(pizza);
    cart.add(karahi);
    expect(cart.get().lines.map((l) => [l.menuItemId, l.quantity])).toEqual([
      ['m-1', 2],
      ['m-2', 1],
    ]);
    expect(estimatedSubtotal(cart.get().lines)).toBe('4201.00');
    cart.decrement('m-2');
    expect(cart.get().lines).toHaveLength(1);
    cart.remove('m-1');
    expect(cart.get().lines).toEqual([]);
  });

  it('persists to sessionStorage and a different table starts an empty cart', () => {
    cart.setTable(TABLE_A);
    cart.add(pizza);
    cart.reload();
    expect(cart.get().lines).toHaveLength(1);
    expect(JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '{}')).toMatchObject({ tableToken: TABLE_A });
    cart.setTable(TABLE_A);
    expect(cart.get().lines).toHaveLength(1);
    cart.setTable(TABLE_B);
    expect(cart.get()).toMatchObject({ tableToken: TABLE_B, lines: [], trackingToken: null });
  });

  it('D5: reuses one tracking token for retries and drops it when the cart changes', () => {
    cart.setTable(TABLE_A);
    cart.add(pizza);
    let made = 0;
    const make = () => String(++made).padStart(43, 'x');
    const first = cart.trackingToken(make);
    expect(cart.trackingToken(make)).toBe(first);
    cart.setInstructions('m-1', 'less spicy');
    expect(cart.get().trackingToken).toBeNull();
    expect(cart.trackingToken(make)).not.toBe(first);
  });

  it('D3 limits: 20 per dish, 20 dishes, 50 items', () => {
    expect(addBlockedReason([line('a', 20)], 'a')).toBe('You can order at most 20 of one dish.');
    const twenty = Array.from({ length: 20 }, (_, i) => line(`d${String(i)}`, 1));
    expect(addBlockedReason(twenty, 'new')).toBe('An order can contain at most 20 different dishes.');
    expect(addBlockedReason(twenty, 'd1')).toBeNull();
    const fifty = [line('a', 20), line('b', 20), line('c', 10)];
    expect(totalItems(fifty)).toBe(50);
    expect(addBlockedReason(fifty, 'c')).toBe('An order can contain at most 50 items.');
    cart.setTable(TABLE_A);
    for (let i = 0; i < 25; i += 1) cart.add(pizza);
    expect(cart.get().lines[0]?.quantity).toBe(20);
  });

  it('caps instructions at 300 characters', () => {
    cart.setTable(TABLE_A);
    cart.add(pizza);
    cart.setInstructions('m-1', 'x'.repeat(400));
    expect(cart.get().lines[0]?.instructions).toHaveLength(300);
  });

  it('refreshes names and prices from the live menu but keeps unavailable lines visible', () => {
    cart.setTable(TABLE_A);
    cart.add(pizza);
    cart.add(karahi);
    cart.syncWithMenu([{ id: 'c', name: 'Mains', items: [{ ...pizza, description: null, price: '1300.00' }] }]);
    expect(cart.get().lines.map((l) => [l.menuItemId, l.price])).toEqual([
      ['m-1', '1300.00'],
      ['m-2', '1800.00'],
    ]);
  });

  it('treats storage as untrusted: malformed data falls back to an empty cart', () => {
    expect(parseStoredState('not json').lines).toEqual([]);
    expect(parseStoredState(JSON.stringify({ tableToken: 'bad', lines: [line('a', 1)] }))).toMatchObject({
      tableToken: null,
      lines: [],
    });
    const parsed = parseStoredState(
      JSON.stringify({
        tableToken: TABLE_A,
        lines: [line('a', 1), { ...line('b', 1), quantity: 999 }, { ...line('c', 1), price: '1e9' }, 'junk'],
        trackingToken: '<script>',
        lastOrder: { orderNumber: 'x' },
      }),
    );
    expect(parsed).toEqual({
      tableToken: TABLE_A,
      lines: [line('a', 1)],
      trackingToken: null,
      lastOrder: null,
      tableRejected: false,
    });
  });

  it('forgetTable clears the table and its cart', () => {
    cart.setTable(TABLE_A);
    cart.add(pizza);
    cart.forgetTable();
    expect(cart.get()).toEqual({
      tableToken: null,
      lines: [],
      trackingToken: null,
      lastOrder: null,
      tableRejected: true,
    });
    cart.setTable(TABLE_A);
    expect(cart.get().tableRejected).toBe(false);
  });
});
