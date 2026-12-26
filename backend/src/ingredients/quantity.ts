/**
 * F07 exact quantities (human-approved 2026-12-07). No floating point anywhere.
 *
 * API format: a decimal STRING with up to 3 fractional digits, e.g. "1500", "2.5", "0.125" (no sign, exponent,
 * spaces or thousands separators). Range 0 .. 10,000,000 in the canonical base unit (G, ML or PCS).
 * PCS quantities must be whole numbers. Internally quantities are exact integers of thousandths (bigint),
 * matching the database type DECIMAL(12,3).
 *
 * Stock status (human decision 2026-12-07):
 *   OUT_OF_STOCK  stock = 0
 *   LOW_STOCK     0 < stock < minimum
 *   HEALTHY       stock > 0 and stock >= minimum
 */
export type IngredientUnit = 'G' | 'ML' | 'PCS';
export const INGREDIENT_UNITS: readonly IngredientUnit[] = ['G', 'ML', 'PCS'];

export type StockStatus = 'HEALTHY' | 'LOW_STOCK' | 'OUT_OF_STOCK';

export const QUANTITY_PATTERN = /^\d{1,8}(?:\.\d{1,3})?$/;
const SCALE = 1000n;
export const QUANTITY_MAX_THOUSANDTHS = 10_000_000n * SCALE;

export class QuantityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuantityError';
  }
}

/** Exact thousandths of a validated quantity string. */
export function toThousandths(text: string): bigint {
  const [whole = '0', fraction = ''] = text.split('.');
  return BigInt(whole) * SCALE + BigInt(fraction.padEnd(3, '0'));
}

/** Canonical "N.ddd" text for thousandths (the form PostgreSQL DECIMAL(12,3) returns). */
export function fromThousandths(value: bigint): string {
  const whole = value / SCALE;
  const fraction = (value % SCALE).toString().padStart(3, '0');
  return `${whole.toString()}.${fraction}`;
}

/**
 * Validates an untrusted quantity for a unit. Returns the canonical "N.ddd" string and exact thousandths.
 * Messages name the field only (values are never echoed).
 */
export function parseQuantity(
  value: unknown,
  unit: IngredientUnit,
  field: string,
): { text: string; thousandths: bigint } {
  if (typeof value !== 'string' || !QUANTITY_PATTERN.test(value)) {
    throw new QuantityError(`${field} must be a decimal string with at most 3 decimal places (for example "2.5").`);
  }
  const thousandths = toThousandths(value);
  if (thousandths > QUANTITY_MAX_THOUSANDTHS) throw new QuantityError(`${field} must be at most 10,000,000.`);
  if (unit === 'PCS' && thousandths % SCALE !== 0n) throw new QuantityError(`${field} must be a whole number for PCS.`);
  return { text: fromThousandths(thousandths), thousandths };
}

/** Thousandths of a database DECIMAL(12,3) value (Prisma Decimal or its string form). */
export function decimalToThousandths(value: { toFixed(digits: number): string } | string): bigint {
  const text = typeof value === 'string' ? value : value.toFixed(3);
  if (!/^\d+(?:\.\d+)?$/.test(text)) throw new Error('Unexpected stored quantity');
  const [whole = '0', fraction = ''] = text.split('.');
  return BigInt(whole) * SCALE + BigInt(fraction.slice(0, 3).padEnd(3, '0'));
}

export function stockStatus(stock: bigint, minimum: bigint): StockStatus {
  if (stock === 0n) return 'OUT_OF_STOCK';
  if (stock < minimum) return 'LOW_STOCK';
  return 'HEALTHY';
}
