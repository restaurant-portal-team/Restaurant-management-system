import { formatCents, parsePrice, PriceError, priceText } from './money.js';

describe('parsePrice (F09 D4: 0.01..1000000.00, 2 decimals, strings only)', () => {
  it.each([
    ['450', '450.00', 45000n],
    ['450.5', '450.50', 45050n],
    ['0.01', '0.01', 1n],
    ['1000000', '1000000.00', 100_000_000n],
    ['1000000.00', '1000000.00', 100_000_000n],
    ['99.99', '99.99', 9999n],
  ])('accepts %s -> %s', (input, text, cents) => {
    expect(parsePrice(input)).toEqual({ text, cents });
  });

  it.each([
    ['0'],
    ['0.00'],
    ['1000000.01'],
    ['10000000'],
    ['1.234'],
    ['-1'],
    ['+1'],
    ['1e3'],
    ['0x10'],
    [' 12'],
    ['12 '],
    ['012'],
    ['1,000'],
    ['.5'],
    ['5.'],
    [''],
    ['NaN'],
    ['Infinity'],
  ])('rejects %j', (input) => {
    expect(() => parsePrice(input)).toThrow(PriceError);
  });

  it.each([[12], [12.5], [null], [undefined], [true], [{}], [['1']]])('rejects non-string %j', (input) => {
    expect(() => parsePrice(input)).toThrow(PriceError);
  });

  it('formats cents and Prisma decimals exactly', () => {
    expect(formatCents(5n)).toBe('0.05');
    expect(formatCents(123456n)).toBe('1234.56');
    expect(priceText('7.5')).toBe('7.50');
    expect(priceText({ toFixed: () => '12.30' })).toBe('12.30');
  });
});
