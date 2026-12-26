import { describe, expect, it } from 'vitest';
import { ApiError } from '../../lib/api-client';
import { classify, newIdempotencyKey, samePayload } from './idempotency';
import { fromThousandths, statusOf, toThousandths } from './stock-math';

describe('idempotency helpers', () => {
  it('creates a fresh UUID per logical submission', () => {
    const a = newIdempotencyKey();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(newIdempotencyKey()).not.toBe(a);
  });

  it('distinguishes confirmed rejections from unknown (network) outcomes', () => {
    expect(classify(new ApiError('Conflict', 409))).toEqual({ kind: 'rejected', status: 409, message: 'Conflict' });
    expect(classify(new ApiError('Busy', 503))).toMatchObject({ kind: 'rejected', status: 503 });
    expect(classify(new ApiError('The server could not be reached.', null)).kind).toBe('unknown');
    expect(classify(new Error('boom')).kind).toBe('unknown');
  });

  it('treats only identical payloads as the same submission', () => {
    const p = {
      ingredientId: 'i',
      type: 'STOCK_IN' as const,
      quantity: '1',
      expectedStock: '0.000',
      expectedStockVersion: '0',
    };
    expect(samePayload(p, { ...p })).toBe(true);
    expect(samePayload(p, { ...p, quantity: '2' })).toBe(false);
    expect(samePayload(p, { ...p, expectedStockVersion: '1' })).toBe(false);
  });
});

describe('exact stock math', () => {
  it('adds and subtracts without floating point', () => {
    expect(fromThousandths(toThousandths('0.1') + toThousandths('0.2'))).toBe('0.300');
    expect(fromThousandths(toThousandths('10.000') - toThousandths('12.5'))).toBe('-2.500');
  });

  it.each([
    ['0', '100', 'OUT_OF_STOCK'],
    ['0', '0', 'OUT_OF_STOCK'],
    ['0.001', '0', 'HEALTHY'],
    ['99.999', '100', 'LOW_STOCK'],
    ['100', '100', 'HEALTHY'],
    ['100.001', '100', 'HEALTHY'],
  ] as const)('stock %s / minimum %s -> %s', (stock, minimum, status) => {
    expect(statusOf(toThousandths(stock), toThousandths(minimum))).toBe(status);
  });
});
