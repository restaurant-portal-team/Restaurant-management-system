import { describe, expect, it } from 'vitest';
import { editableQuantity, formatQuantity, toBaseQuantity } from './quantity-input';

describe('exact quantity entry (no floating point)', () => {
  it.each([
    ['2.5', 'kg', 'G', '2500'],
    ['0.0015', 'kg', 'G', '1.5'],
    ['1.234', 'L', 'ML', '1234'],
    ['0.1', 'kg', 'G', '100'],
    ['10000', 'kg', 'G', '10000000'],
    ['1500', 'g', 'G', '1500'],
    ['0.125', 'ml', 'ML', '0.125'],
    ['007', 'pcs', 'PCS', '7'],
    ['2.500', 'g', 'G', '2.5'],
    ['0', 'kg', 'G', '0'],
  ] as const)('%s %s -> %s base (%s)', (input, inputUnit, unit, expected) => {
    expect(toBaseQuantity(input, inputUnit, unit)).toEqual({ ok: true, value: expected });
  });

  it('is exact where floating point is not (0.1 kg + 0.2 kg style values)', () => {
    expect(toBaseQuantity('0.3', 'kg', 'G')).toEqual({ ok: true, value: '300' });
    expect(toBaseQuantity('1.005', 'L', 'ML')).toEqual({ ok: true, value: '1005' });
  });

  it.each([
    ['-1', 'g', 'G', /number/],
    ['1,000', 'g', 'G', /number/],
    ['1e3', 'g', 'G', /number/],
    ['', 'g', 'G', /number/],
    ['1.2345', 'g', 'G', /3 decimal places/],
    ['0.0000001', 'kg', 'G', /3 decimal places/],
    ['10000000.001', 'g', 'G', /10,000,000/],
    ['10001', 'kg', 'G', /10,000,000/],
    ['1.5', 'pcs', 'PCS', /whole number/],
  ] as const)('rejects %s %s', (input, inputUnit, unit, message) => {
    const result = toBaseQuantity(input, inputUnit, unit);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(message);
  });

  it('formats canonical API values for display and editing', () => {
    expect(formatQuantity('1500.000')).toBe('1,500');
    expect(formatQuantity('2.500')).toBe('2.5');
    expect(formatQuantity('10000000.000')).toBe('10,000,000');
    expect(editableQuantity('1234567.125')).toBe('1234567.125');
  });
});
