/**
 * F09 price helpers (decision D4: Rs / PKR, 2 decimals, 0.01..1,000,000.00). Exact string/BigInt handling - never
 * floating point. The server validates again; this only gives immediate feedback and display formatting.
 */
const PRICE_PATTERN = /^(0|[1-9]\d{0,6})(?:\.(\d{1,2}))?$/;
const MAX_CENTS = 100_000_000n;
const grouping = new Intl.NumberFormat('en-US');

export type PriceInput = { ok: true; value: string } | { ok: false; error: string };

/** Accepts "1200", "1,200", "1200.5"; returns the canonical "N.dd" string sent to the API. */
export function parsePriceInput(raw: string): PriceInput {
  const text = raw.trim().replace(/,/g, '');
  if (text === '') return { ok: false, error: 'Enter a price.' };
  const match = PRICE_PATTERN.exec(text);
  if (match === null)
    return { ok: false, error: 'Use a number with at most 2 decimal places, for example 450 or 450.50.' };
  const [, whole = '0', fraction = ''] = match;
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (cents < 1n) return { ok: false, error: 'The price must be at least Rs 0.01.' };
  if (cents > MAX_CENTS) return { ok: false, error: 'The price can be at most Rs 1,000,000.' };
  return { ok: true, value: `${(cents / 100n).toString()}.${(cents % 100n).toString().padStart(2, '0')}` };
}

/** "1200.00" -> "Rs 1,200"; "1200.50" -> "Rs 1,200.50". */
export function formatPrice(price: string): string {
  const [whole = '0', fraction = '00'] = price.split('.');
  const grouped = grouping.format(BigInt(whole));
  return fraction === '00' ? `Rs ${grouped}` : `Rs ${grouped}.${fraction.padEnd(2, '0')}`;
}

/** Value shown in the edit form: "1200.00" -> "1200", "1200.50" -> "1200.50". */
export function editablePrice(price: string): string {
  return price.endsWith('.00') ? price.slice(0, -3) : price;
}
