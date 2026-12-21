import { useSyncExternalStore } from 'react';
import {
  MAX_INSTRUCTIONS_LENGTH,
  MAX_LINE_QUANTITY,
  MAX_ORDER_ITEMS,
  MAX_ORDER_LINES,
  type PlacedOrder,
  parsePlacedOrder,
  type PublicCategory,
  TOKEN_PATTERN,
} from './order-api';

/**
 * F11 guest cart (decision D8): kept in sessionStorage for this browser tab only, bound to ONE table token. A different
 * table token starts a fresh cart. Prices here are display estimates; the server always recalculates (D7).
 */
export interface CartLine {
  menuItemId: string;
  name: string;
  /** Last known menu price "N.dd" (estimate only). */
  price: string;
  quantity: number;
  instructions: string;
}

export interface GuestState {
  tableToken: string | null;
  lines: CartLine[];
  /** D5: reference reused when a submission is retried; cleared whenever the cart changes. */
  trackingToken: string | null;
  /** The order just placed, shown on the confirmation view until dismissed. */
  lastOrder: PlacedOrder | null;
  /** The server rejected the last table token (unknown, rotated or inactive): the guest must scan again. */
  tableRejected: boolean;
}

export const STORAGE_KEY = 'restonex.guest.v1';
const EMPTY: GuestState = { tableToken: null, lines: [], trackingToken: null, lastOrder: null, tableRejected: false };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function parseLine(value: unknown): CartLine | null {
  if (!isRecord(value)) return null;
  const { menuItemId, name, price, quantity, instructions } = value;
  if (
    typeof menuItemId !== 'string' ||
    typeof name !== 'string' ||
    typeof price !== 'string' ||
    !/^\d{1,8}\.\d{2}$/.test(price) ||
    typeof quantity !== 'number' ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > MAX_LINE_QUANTITY ||
    typeof instructions !== 'string'
  ) {
    return null;
  }
  return { menuItemId, name, price, quantity, instructions: instructions.slice(0, MAX_INSTRUCTIONS_LENGTH) };
}

/** Storage is untrusted input: anything malformed falls back to an empty cart. */
export function parseStoredState(raw: string | null): GuestState {
  if (raw === null) return EMPTY;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return EMPTY;
    const {
      tableToken: rawTable,
      lines: rawLines,
      trackingToken: rawTracking,
      lastOrder: rawOrder,
      tableRejected,
    } = value;
    const tableToken = typeof rawTable === 'string' && TOKEN_PATTERN.test(rawTable) ? rawTable : null;
    const lines = Array.isArray(rawLines)
      ? rawLines
          .map(parseLine)
          .filter((line): line is CartLine => line !== null)
          .slice(0, MAX_ORDER_LINES)
      : [];
    const trackingToken = typeof rawTracking === 'string' && TOKEN_PATTERN.test(rawTracking) ? rawTracking : null;
    let lastOrder: PlacedOrder | null = null;
    try {
      lastOrder = rawOrder === null || rawOrder === undefined ? null : parsePlacedOrder(rawOrder);
    } catch {
      lastOrder = null;
    }
    return {
      tableToken,
      lines: tableToken === null ? [] : lines,
      trackingToken,
      lastOrder,
      tableRejected: tableRejected === true,
    };
  } catch {
    return EMPTY;
  }
}

function read(): GuestState {
  try {
    return parseStoredState(sessionStorage.getItem(STORAGE_KEY));
  } catch {
    return EMPTY;
  }
}

let state: GuestState = read();
const listeners = new Set<() => void>();

function commit(next: GuestState): void {
  state = next;
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage full or blocked: the cart still works for this page view.
  }
  for (const listener of listeners) listener();
}

/** Cart contents changed: a new submission needs a new reference (the server rejects a reused one with other lines). */
const edit = (lines: CartLine[]): void => {
  commit({ ...state, lines, trackingToken: null });
};

export function totalItems(lines: CartLine[]): number {
  return lines.reduce((sum, line) => sum + line.quantity, 0);
}

export function toCents(price: string): bigint {
  const [whole = '0', fraction = '00'] = price.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0').slice(0, 2));
}

export function centsToPrice(cents: bigint): string {
  return `${(cents / 100n).toString()}.${(cents % 100n).toString().padStart(2, '0')}`;
}

export function estimatedSubtotal(lines: CartLine[]): string {
  return centsToPrice(lines.reduce((sum, line) => sum + toCents(line.price) * BigInt(line.quantity), 0n));
}

/** Why one more of this dish cannot be added (D3), or null when it can. */
export function addBlockedReason(lines: CartLine[], menuItemId: string): string | null {
  const line = lines.find((l) => l.menuItemId === menuItemId);
  if (line === undefined && lines.length >= MAX_ORDER_LINES) {
    return `An order can contain at most ${String(MAX_ORDER_LINES)} different dishes.`;
  }
  if (line !== undefined && line.quantity >= MAX_LINE_QUANTITY) {
    return `You can order at most ${String(MAX_LINE_QUANTITY)} of one dish.`;
  }
  if (totalItems(lines) >= MAX_ORDER_ITEMS) return `An order can contain at most ${String(MAX_ORDER_ITEMS)} items.`;
  return null;
}

export const cart = {
  get: (): GuestState => state,
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  /** A (new) table from a scanned QR link; switching tables starts an empty cart. */
  setTable(tableToken: string): void {
    if (state.tableToken === tableToken) return;
    commit({ tableToken, lines: [], trackingToken: null, lastOrder: null, tableRejected: false });
  },
  /** The server rejected the table (unknown, rotated or inactive): forget it and its cart. */
  forgetTable(): void {
    commit({ ...EMPTY, tableRejected: true });
  },
  add(dish: { id: string; name: string; price: string }): void {
    if (addBlockedReason(state.lines, dish.id) !== null) return;
    const existing = state.lines.find((l) => l.menuItemId === dish.id);
    edit(
      existing
        ? state.lines.map((l) => (l.menuItemId === dish.id ? { ...l, quantity: l.quantity + 1 } : l))
        : [...state.lines, { menuItemId: dish.id, name: dish.name, price: dish.price, quantity: 1, instructions: '' }],
    );
  },
  decrement(menuItemId: string): void {
    edit(
      state.lines
        .map((l) => (l.menuItemId === menuItemId ? { ...l, quantity: l.quantity - 1 } : l))
        .filter((l) => l.quantity > 0),
    );
  },
  remove(menuItemId: string): void {
    edit(state.lines.filter((l) => l.menuItemId !== menuItemId));
  },
  setInstructions(menuItemId: string, instructions: string): void {
    edit(
      state.lines.map((l) =>
        l.menuItemId === menuItemId ? { ...l, instructions: instructions.slice(0, MAX_INSTRUCTIONS_LENGTH) } : l,
      ),
    );
  },
  /** Refresh names/prices from the live menu (estimates only); unavailable dishes stay so the guest can see them. */
  syncWithMenu(categories: PublicCategory[]): void {
    const byId = new Map(categories.flatMap((c) => c.items).map((d) => [d.id, d]));
    const stale = state.lines.some((l) => {
      const dish = byId.get(l.menuItemId);
      return dish !== undefined && (dish.price !== l.price || dish.name !== l.name);
    });
    if (!stale) return;
    commit({
      ...state,
      lines: state.lines.map((l) => {
        const dish = byId.get(l.menuItemId);
        return dish === undefined ? l : { ...l, name: dish.name, price: dish.price };
      }),
    });
  },
  /** D5: the reference for this submission, created once and reused on retries of the same cart. */
  trackingToken(create: () => string): string {
    if (state.trackingToken !== null) return state.trackingToken;
    const trackingToken = create();
    commit({ ...state, trackingToken });
    return trackingToken;
  },
  orderPlaced(order: PlacedOrder): void {
    commit({ ...state, lines: [], trackingToken: null, lastOrder: order });
  },
  dismissOrder(): void {
    commit({ ...state, lastOrder: null });
  },
  /** Tests only: reload from storage. */
  reload(): void {
    state = read();
    for (const listener of listeners) listener();
  },
};

export function useGuestCart(): GuestState {
  return useSyncExternalStore(cart.subscribe, cart.get, cart.get);
}
