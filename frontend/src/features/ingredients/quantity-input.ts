/**
 * F07 exact quantity entry (no floating point). The Owner may type grams or kilograms (G) and millilitres or litres
 * (ML); pieces for PCS. Values are converted by moving the decimal point (string arithmetic) into the canonical base
 * unit the API and database store. The backend re-validates everything independently.
 *
 * Stock status (human decision 2026-12-07): OUT_OF_STOCK stock = 0; LOW_STOCK 0 < stock < minimum;
 * HEALTHY stock > 0 and stock >= minimum (computed by the API; mirrored here only for labels).
 */
export type IngredientUnit = 'G' | 'ML' | 'PCS';
export type InputUnit = 'g' | 'kg' | 'ml' | 'L' | 'pcs';

export const INPUT_UNITS: Record<IngredientUnit, readonly InputUnit[]> = {
  G: ['g', 'kg'],
  ML: ['ml', 'L'],
  PCS: ['pcs'],
};

export const UNIT_LABEL: Record<IngredientUnit, string> = {
  G: 'Grams (g)',
  ML: 'Millilitres (ml)',
  PCS: 'Pieces (pcs)',
};
export const BASE_SYMBOL: Record<IngredientUnit, string> = { G: 'g', ML: 'ml', PCS: 'pcs' };

const NUMBER = /^(\d+)(?:\.(\d+))?$/;
const MAX_WHOLE = 10_000_000n;

export type Conversion = { ok: true; value: string } | { ok: false; error: string };

/** Converts typed text in an input unit to the canonical base-unit decimal string the API accepts. */
export function toBaseQuantity(raw: string, inputUnit: InputUnit, unit: IngredientUnit): Conversion {
  const text = raw.trim();
  const match = NUMBER.exec(text);
  if (!match) return { ok: false, error: 'Enter a number such as 2 or 2.5 (no minus sign or commas).' };
  let whole = match[1] ?? '0';
  let fraction = match[2] ?? '';
  if (inputUnit === 'kg' || inputUnit === 'L') {
    // x 1000: move the decimal point three places to the right.
    const padded = fraction.padEnd(3, '0');
    whole = whole + padded.slice(0, 3);
    fraction = padded.slice(3);
  }
  fraction = fraction.replace(/0+$/, '');
  whole = whole.replace(/^0+(?=\d)/, '');
  if (fraction.length > 3) {
    return { ok: false, error: `Use at most 3 decimal places in ${BASE_SYMBOL[unit]}.` };
  }
  if (BigInt(whole) > MAX_WHOLE || (BigInt(whole) === MAX_WHOLE && fraction !== '')) {
    return { ok: false, error: `Use at most 10,000,000 ${BASE_SYMBOL[unit]}.` };
  }
  if (unit === 'PCS' && fraction !== '') return { ok: false, error: 'Pieces must be a whole number.' };
  return { ok: true, value: fraction === '' ? whole : `${whole}.${fraction}` };
}

/** "1500.000" -> "1,500"; "2.500" -> "2.5" (display only, from the API's canonical string). */
export function formatQuantity(canonical: string): string {
  const [whole = '0', fraction = ''] = canonical.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const trimmed = fraction.replace(/0+$/, '');
  return trimmed ? `${grouped}.${trimmed}` : grouped;
}

/** Text for an input box from a canonical value, in the base unit. */
export function editableQuantity(canonical: string): string {
  return formatQuantity(canonical).replace(/,/g, '');
}
