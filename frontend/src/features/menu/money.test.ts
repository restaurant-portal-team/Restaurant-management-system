import { describe, expect, it } from 'vitest';
import { editablePrice, formatPrice, parsePriceInput } from './money';

describe('menu price helpers (D4)', () => {
  it.each([
    ['450', '450.00'],
    ['450.5', '450.50'],
    [' 1,200.75 ', '1200.75'],
    ['0.01', '0.01'],
    ['1000000', '1000000.00'],
  ])('parses %j -> %s', (input, value) => {
    expect(parsePriceInput(input)).toEqual({ ok: true, value });
  });

  it.each([[''], ['0'], ['1.234'], ['-5'], ['1e3'], ['abc'], ['1000000.01'], ['012']])('rejects %j', (input) => {
    expect(parsePriceInput(input).ok).toBe(false);
  });

  it('formats rupees without floating point and round-trips for editing', () => {
    expect(formatPrice('1200.00')).toBe('Rs 1,200');
    expect(formatPrice('1200.50')).toBe('Rs 1,200.50');
    expect(formatPrice('1000000.00')).toBe('Rs 1,000,000');
    expect(editablePrice('450.00')).toBe('450');
    expect(editablePrice('450.50')).toBe('450.50');
  });
});
