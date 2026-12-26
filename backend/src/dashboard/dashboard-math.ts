import { formatCents } from '../menu/money.js';

/**
 * F18 exact arithmetic. Money is BigInt cents end to end (PostgreSQL sums DECIMAL(10,2) exactly and returns the sum as
 * text); JavaScript numbers are never used for an amount.
 * - Average paid order value: cents / orders, rounded half up to whole cents; null when there is no paid order.
 * - Change: (current - previous) / previous x 100, rounded half away from zero to one decimal ("12.5", "-3.0");
 *   null when previous is 0 (no Infinity or NaN) or either side is unavailable.
 */
const SQL_DECIMAL = /^(\d+)(?:\.(\d+))?$/;

export class AggregateFormatError extends Error {
  constructor() {
    super('Unexpected aggregate value from the database');
    this.name = 'AggregateFormatError';
  }
}

/** A non-negative SQL numeric as text ("0", "1250.5", "1250.50") -> cents. Refuses anything finer than cents. */
export function sqlMoneyToCents(text: string): bigint {
  const match = SQL_DECIMAL.exec(text);
  if (match === null) throw new AggregateFormatError();
  const [, whole = '0', fraction = ''] = match;
  if (/[1-9]/.test(fraction.slice(2))) throw new AggregateFormatError();
  return BigInt(whole) * 100n + BigInt(fraction.slice(0, 2).padEnd(2, '0'));
}

/** A non-negative SQL integer as text -> number; refuses values beyond the safe integer range. */
export function sqlCount(text: string): number {
  if (!/^\d+$/.test(text)) throw new AggregateFormatError();
  const value = BigInt(text);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new AggregateFormatError();
  return Number(value);
}

/** a / b rounded half up, for a >= 0 and b > 0. */
function divideHalfUp(a: bigint, b: bigint): bigint {
  return (2n * a + b) / (2n * b);
}

export function averageCents(totalCents: bigint, orders: number): bigint | null {
  if (orders === 0) return null;
  return divideHalfUp(totalCents, BigInt(orders));
}

export function changePercent(current: bigint | null, previous: bigint | null): string | null {
  if (current === null || previous === null || previous === 0n) return null;
  const diff = (current - previous) * 1000n;
  const negative = diff < 0n;
  const tenths = divideHalfUp(negative ? -diff : diff, previous);
  const text = `${(tenths / 10n).toString()}.${(tenths % 10n).toString()}`;
  return negative && tenths !== 0n ? `-${text}` : text;
}

export interface MoneyMetric {
  current: string;
  previous: string;
  changePercent: string | null;
}

export interface CountMetric {
  current: number;
  previous: number;
  changePercent: string | null;
}

export interface AverageMetric {
  current: string | null;
  previous: string | null;
  changePercent: string | null;
}

export function moneyMetric(current: bigint, previous: bigint): MoneyMetric {
  return { current: formatCents(current), previous: formatCents(previous), changePercent: changePercent(current, previous) };
}

export function countMetric(current: number, previous: number): CountMetric {
  return { current, previous, changePercent: changePercent(BigInt(current), BigInt(previous)) };
}

export function averageMetric(current: bigint | null, previous: bigint | null): AverageMetric {
  return {
    current: current === null ? null : formatCents(current),
    previous: previous === null ? null : formatCents(previous),
    changePercent: changePercent(current, previous),
  };
}
