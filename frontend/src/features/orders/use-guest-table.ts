import { useEffect } from 'react';
import { ApiError } from '../../lib/api-client';
import { cart, useGuestCart } from './cart-store';
import { TOKEN_PATTERN } from './order-api';
import { useVerifiedTable } from './use-orders';

const TABLE_HASH = /^#table=([A-Za-z0-9_-]{43})$/;

/** The QR link's table token, if the page was opened from one (F06: /menu#table=<token>). */
export function tokenFromHash(hash: string): string | null {
  const token = TABLE_HASH.exec(hash)?.[1];
  return token !== undefined && TOKEN_PATTERN.test(token) ? token : null;
}

/** A "#table=" link that is not a well-formed token (damaged QR, truncated copy): must not fall back to another table. */
export function isMalformedTableHash(hash: string): boolean {
  return hash.startsWith('#table=') && tokenFromHash(hash) === null;
}

/** Shared by the menu and cart pages: the server-verified table, or whether the guest must scan again. */
export function useGuestTable() {
  const guest = useGuestCart();
  const table = useVerifiedTable(guest.tableToken);
  const rejected = table.error instanceof ApiError && table.error.status === 404;
  useEffect(() => {
    if (rejected) cart.forgetTable();
  }, [rejected]);
  return { guest, table, invalid: rejected || (guest.tableToken === null && guest.tableRejected) };
}
