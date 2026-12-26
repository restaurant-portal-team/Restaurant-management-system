import { describe, expect, it } from 'vitest';
import { parseRecipeQuantity } from './recipe-api';

describe('parseRecipeQuantity (F10 D2)', () => {
  it.each([
    ['150', 'G', '150.000'],
    [' 1,500.5 ', 'G', '1500.500'],
    ['0.001', 'ML', '0.001'],
    ['100000', 'G', '100000.000'],
    ['2', 'PCS', '2.000'],
    ['007', 'G', '7.000'],
  ] as const)('%j %s -> %s', (raw, unit, value) => {
    expect(parseRecipeQuantity(raw, unit)).toEqual({ ok: true, value });
  });

  it.each([
    ['', 'G', 'Enter a quantity.'],
    ['0', 'G', 'The quantity must be greater than 0.'],
    ['0.0004', 'G', 'Use a number with at most 3 decimal places.'],
    ['-1', 'G', 'Use a number with at most 3 decimal places.'],
    ['1e3', 'G', 'Use a number with at most 3 decimal places.'],
    ['100000.001', 'G', 'Use at most 100,000.'],
    ['1.5', 'PCS', 'Pieces must be a whole number.'],
  ] as const)('%j %s is rejected', (raw, unit, error) => {
    expect(parseRecipeQuantity(raw, unit)).toEqual({ ok: false, error });
  });
});
