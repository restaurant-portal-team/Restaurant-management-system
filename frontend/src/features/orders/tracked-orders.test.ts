import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_TRACKED, parseTracked, TRACKED_KEY, TRACKED_TTL_MS, trackedOrders } from './tracked-orders';

const token = (n: number) => String(n).padStart(43, 'a');
const NOW = 1_800_000_000_000;
const entry = (n: number, savedAt = NOW) => ({ token: token(n), orderNumber: n, savedAt });
const stored = () => JSON.parse(localStorage.getItem(TRACKED_KEY) ?? '[]') as { orderNumber: number }[];

beforeEach(() => {
  localStorage.clear();
  trackedOrders.refresh();
});

describe('parseTracked', () => {
  it('drops expired, future-dated and malformed entries and never throws', () => {
    const raw = JSON.stringify([
      entry(1),
      entry(2, NOW - TRACKED_TTL_MS),
      entry(3, NOW - TRACKED_TTL_MS + 1),
      entry(4, NOW + 3_600_000),
      { ...entry(5), token: '<script>' },
      { ...entry(6), orderNumber: '6' },
      null,
    ]);
    expect(parseTracked(raw, NOW).map((e) => e.orderNumber)).toEqual([1, 3]);
    for (const bad of [null, '', '{', '{"a":1}', '5']) expect(parseTracked(bad, NOW)).toEqual([]);
  });
});

describe('trackedOrders', () => {
  it('stores only the token, order number and time; newest first; at most 10', () => {
    for (let n = 1; n <= MAX_TRACKED + 2; n += 1) trackedOrders.add(token(n), n);
    expect(trackedOrders.get()).toHaveLength(MAX_TRACKED);
    expect(stored()[0]?.orderNumber).toBe(MAX_TRACKED + 2);
    expect(Object.keys(stored()[0] ?? {})).toEqual(['token', 'orderNumber', 'savedAt']);
    trackedOrders.add(token(5), 5);
    expect(stored().filter((e) => e.orderNumber === 5)).toHaveLength(1);
  });

  it('keeps orders another tab saved, follows its changes, and removes the key with the last order', () => {
    const listener = vi.fn();
    const unsubscribe = trackedOrders.subscribe(listener);
    localStorage.setItem(TRACKED_KEY, JSON.stringify([entry(1, Date.now())]));
    window.dispatchEvent(new StorageEvent('storage', { key: TRACKED_KEY }));
    expect(trackedOrders.get().map((e) => e.orderNumber)).toEqual([1]);
    expect(listener).toHaveBeenCalledTimes(1);
    localStorage.setItem(TRACKED_KEY, JSON.stringify([entry(2, Date.now()), entry(1, Date.now())]));
    trackedOrders.add(token(3), 3);
    expect(trackedOrders.get().map((e) => e.orderNumber)).toEqual([3, 2, 1]);
    for (const n of [1, 2, 3]) trackedOrders.remove(n);
    expect(localStorage.getItem(TRACKED_KEY)).toBeNull();
    unsubscribe();
  });
});
