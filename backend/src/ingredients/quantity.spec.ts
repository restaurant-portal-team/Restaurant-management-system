import {
  decimalToThousandths,
  fromThousandths,
  parseQuantity,
  QuantityError,
  stockStatus,
  toThousandths,
} from './quantity.js';

describe('F07 exact quantities', () => {
  it.each([
    ['0', 'G', '0.000', 0n],
    ['1500', 'G', '1500.000', 1_500_000n],
    ['2.5', 'ML', '2.500', 2_500n],
    ['0.001', 'G', '0.001', 1n],
    ['0.125', 'ML', '0.125', 125n],
    ['10000000', 'G', '10000000.000', 10_000_000_000n],
    ['12', 'PCS', '12.000', 12_000n],
    ['007', 'PCS', '7.000', 7_000n],
  ] as const)('parses %s %s exactly', (input, unit, text, thousandths) => {
    expect(parseQuantity(input, unit, 'q')).toEqual({ text, thousandths });
  });

  it('never uses floating point (0.1 + 0.2 style sums stay exact)', () => {
    expect(toThousandths('0.1') + toThousandths('0.2')).toBe(toThousandths('0.3'));
    expect(fromThousandths(toThousandths('1234567.891'))).toBe('1234567.891');
  });

  it.each([
    ['negative', '-1'],
    ['plus sign', '+1'],
    ['4 decimals', '1.2345'],
    ['exponent', '1e3'],
    ['comma', '1,000'],
    ['spaces', ' 1'],
    ['empty', ''],
    ['dot only', '.'],
    ['leading dot', '.5'],
    ['trailing dot', '5.'],
    ['too many digits', '123456789'],
    ['above the limit', '10000000.001'],
    ['unicode digits', '١٢'],
  ])('rejects %s', (_label, input) => {
    expect(() => parseQuantity(input, 'G', 'q')).toThrow(QuantityError);
  });

  it.each([5, null, undefined, {}, ['1']])('rejects non-strings (%s)', (input) => {
    expect(() => parseQuantity(input, 'G', 'q')).toThrow(/decimal string/);
  });

  it('requires whole numbers for PCS only', () => {
    expect(() => parseQuantity('1.5', 'PCS', 'initialStock')).toThrow('initialStock must be a whole number for PCS.');
    expect(parseQuantity('1.5', 'G', 'q').text).toBe('1.500');
    expect(parseQuantity('3.000', 'PCS', 'q').text).toBe('3.000');
  });

  it('reads stored DECIMAL(12,3) values (Prisma Decimal or text)', () => {
    expect(decimalToThousandths('12.500')).toBe(12_500n);
    expect(decimalToThousandths({ toFixed: () => '0.001' })).toBe(1n);
  });

  describe('stock status (human decision 2026-12-07)', () => {
    const s = (stock: string, minimum: string) => stockStatus(toThousandths(stock), toThousandths(minimum));
    it.each([
      ['zero stock', '0', '100', 'OUT_OF_STOCK'],
      ['zero stock and zero minimum', '0', '0', 'OUT_OF_STOCK'],
      ['zero minimum, positive stock', '0.001', '0', 'HEALTHY'],
      ['below minimum', '99.999', '100', 'LOW_STOCK'],
      ['just above zero, below minimum', '0.001', '100', 'LOW_STOCK'],
      ['equal to minimum', '100', '100', 'HEALTHY'],
      ['above minimum', '100.001', '100', 'HEALTHY'],
    ])('%s -> %s', (_label, stock, minimum, expected) => {
      expect(s(stock, minimum)).toBe(expected);
    });
  });
});
