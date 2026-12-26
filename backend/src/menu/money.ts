/**
 * F09 exact money handling (decision D4: Rs / PKR, 2 decimal places, 0.01..1,000,000.00).
 *
 * Prices travel as decimal STRINGS and are validated with a strict pattern and BigInt cents - never JavaScript numbers or
 * floating point. PostgreSQL stores them as DECIMAL(10,2) with the existing CHECK (price >= 0) as the backstop.
 */
export const PRICE_MIN_CENTS = 1n;
export const PRICE_MAX_CENTS = 100_000_000n; // 1,000,000.00
export const PRICE_MESSAGE =
  'price must be a decimal string from 0.01 to 1000000.00 with at most 2 decimal places (for example "450" or "450.50")';

export class PriceError extends Error {
  constructor() {
    super(PRICE_MESSAGE);
    this.name = 'PriceError';
  }
}

const PRICE_PATTERN = /^(0|[1-9]\d{0,6})(?:\.(\d{1,2}))?$/;

export interface Price {
  /** Canonical "N.dd". */
  text: string;
  cents: bigint;
}

export function parsePrice(value: unknown): Price {
  if (typeof value !== 'string') throw new PriceError();
  const match = PRICE_PATTERN.exec(value);
  if (match === null) throw new PriceError();
  const [, whole = '0', fraction = ''] = match;
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (cents < PRICE_MIN_CENTS || cents > PRICE_MAX_CENTS) throw new PriceError();
  return { text: formatCents(cents), cents };
}

export function formatCents(cents: bigint): string {
  return `${(cents / 100n).toString()}.${(cents % 100n).toString().padStart(2, '0')}`;
}

type DecimalLike = { toFixed(digits: number): string } | string;

/** Prisma Decimal (or a test string) -> canonical "N.dd". */
export function priceText(value: DecimalLike): string {
  const raw = typeof value === 'string' ? value : value.toFixed(2);
  const [whole = '0', fraction = ''] = raw.split('.');
  return `${whole}.${fraction.padEnd(2, '0').slice(0, 2)}`;
}
