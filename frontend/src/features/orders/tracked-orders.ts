import { useSyncExternalStore } from 'react';
import { TOKEN_PATTERN } from './order-api';

/**
 * F15 (D2): the orders placed from this phone. Each entry holds the unguessable tracking token, which is the only key
 * to that order's status. Kept in localStorage so a second scan of the table's QR code still finds them; entries expire
 * after 12 hours and the guest can remove them. No dish, price or personal data is stored.
 */
export interface TrackedOrder {
  token: string;
  orderNumber: number;
  /** Epoch milliseconds. */
  savedAt: number;
}

export const TRACKED_KEY = 'restonex.tracked-orders.v1';
export const TRACKED_TTL_MS = 12 * 60 * 60_000;
export const MAX_TRACKED = 10;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** Storage is untrusted input: malformed, expired and future-dated entries are dropped. Newest first. */
export function parseTracked(raw: string | null, now: number): TrackedOrder[] {
  if (raw === null) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value
      .flatMap((entry: unknown): TrackedOrder[] => {
        if (!isRecord(entry)) return [];
        const { token, orderNumber, savedAt } = entry;
        if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return [];
        if (typeof orderNumber !== 'number' || !Number.isInteger(orderNumber)) return [];
        if (typeof savedAt !== 'number' || savedAt > now + 60_000 || now - savedAt >= TRACKED_TTL_MS) return [];
        return [{ token, orderNumber, savedAt }];
      })
      .slice(0, MAX_TRACKED);
  } catch {
    return [];
  }
}

function read(): TrackedOrder[] {
  try {
    return parseTracked(localStorage.getItem(TRACKED_KEY), Date.now());
  } catch {
    return state;
  }
}

let state: TrackedOrder[] = [];
state = read();
const listeners = new Set<() => void>();

const same = (a: TrackedOrder[], b: TrackedOrder[]) =>
  a.length === b.length && a.every((entry, index) => entry.token === b[index]?.token);

function apply(next: TrackedOrder[], save: boolean): void {
  if (save) {
    try {
      if (next.length === 0) localStorage.removeItem(TRACKED_KEY);
      else localStorage.setItem(TRACKED_KEY, JSON.stringify(next));
    } catch {
      // Storage blocked: tracking works for this page view only.
    }
  }
  if (same(state, next)) return;
  state = next;
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent): void {
  if (event.key === TRACKED_KEY || event.key === null) apply(read(), false);
}

export const trackedOrders = {
  get: (): TrackedOrder[] => state,
  subscribe: (listener: () => void): (() => void) => {
    if (listeners.size === 0) window.addEventListener('storage', onStorage);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) window.removeEventListener('storage', onStorage);
    };
  },
  /** Re-reads storage first, so another tab's orders are kept. */
  add(token: string, orderNumber: number): void {
    const others = read().filter((entry) => entry.token !== token);
    apply([{ token, orderNumber, savedAt: Date.now() }, ...others].slice(0, MAX_TRACKED), true);
  },
  remove(orderNumber: number): void {
    apply(
      read().filter((entry) => entry.orderNumber !== orderNumber),
      true,
    );
  },
  /** Drops entries that expired while the page was open, or that another tab changed. */
  refresh(): void {
    apply(read(), true);
  },
};

export function useTrackedOrders(): TrackedOrder[] {
  return useSyncExternalStore(trackedOrders.subscribe, trackedOrders.get, trackedOrders.get);
}
