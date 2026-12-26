import type { StockStatus } from '../ingredients/ingredients-api';

/**
 * Exact client-side preview arithmetic (BigInt thousandths; never floating point). The server recomputes everything
 * under a row lock; this is only for the preview. Status rules (human decision 2026-12-07): OUT_OF_STOCK stock = 0;
 * LOW_STOCK 0 < stock < minimum; HEALTHY stock > 0 and stock >= minimum.
 */
const SCALE = 1000n;
export const MAX_STOCK = 10_000_000n * SCALE;

export function toThousandths(value: string): bigint {
  const negative = value.startsWith('-');
  const [whole = '0', fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const result = BigInt(whole) * SCALE + BigInt(fraction.padEnd(3, '0').slice(0, 3));
  return negative ? -result : result;
}

export function fromThousandths(value: bigint): string {
  const negative = value < 0n;
  const magnitude = negative ? -value : value;
  return `${negative ? '-' : ''}${(magnitude / SCALE).toString()}.${(magnitude % SCALE).toString().padStart(3, '0')}`;
}

export function statusOf(stock: bigint, minimum: bigint): StockStatus {
  if (stock === 0n) return 'OUT_OF_STOCK';
  if (stock < minimum) return 'LOW_STOCK';
  return 'HEALTHY';
}
