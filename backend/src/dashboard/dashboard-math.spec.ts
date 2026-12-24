import {
  AggregateFormatError,
  averageCents,
  averageMetric,
  changePercent,
  countMetric,
  moneyMetric,
  sqlCount,
  sqlMoneyToCents,
} from './dashboard-math.js';

describe('F18 exact dashboard arithmetic', () => {
  it('reads PostgreSQL numeric text exactly, without floating point', () => {
    expect(sqlMoneyToCents('0')).toBe(0n);
    expect(sqlMoneyToCents('1250.5')).toBe(125_050n);
    expect(sqlMoneyToCents('0.10')).toBe(10n);
    expect(sqlMoneyToCents('12.340')).toBe(1_234n);
    // Far beyond Number.MAX_SAFE_INTEGER cents: still exact.
    expect(sqlMoneyToCents('123456789012345678.99')).toBe(12_345_678_901_234_567_899n);
    for (const bad of ['-1.00', '12.345', 'abc', '', '1e5', '1.2.3']) {
      expect(() => sqlMoneyToCents(bad)).toThrow(AggregateFormatError);
    }
  });

  it('reads counts and refuses unsafe or malformed values', () => {
    expect(sqlCount('0')).toBe(0);
    expect(sqlCount('42')).toBe(42);
    expect(() => sqlCount('9007199254740993')).toThrow(AggregateFormatError);
    expect(() => sqlCount('-1')).toThrow(AggregateFormatError);
  });

  it('averages paid sales over paid orders only, half up to whole cents', () => {
    expect(averageCents(100_000n, 3)).toBe(33_333n); // 333.333 -> 333.33
    expect(averageCents(1_001n, 2)).toBe(501n); // 5.005 -> 5.01
    expect(averageCents(1_000n, 2)).toBe(500n);
    expect(averageCents(0n, 0)).toBeNull();
    expect(averageCents(5_000n, 0)).toBeNull();
  });

  it('computes change percentages safely, rounding half away from zero', () => {
    expect(changePercent(150n, 100n)).toBe('50.0');
    expect(changePercent(50n, 100n)).toBe('-50.0');
    expect(changePercent(100n, 100n)).toBe('0.0');
    expect(changePercent(1n, 3n)).toBe('-66.7');
    expect(changePercent(1n, 16n)).toBe('-93.8'); // -93.75
    expect(changePercent(17n, 16n)).toBe('6.3'); // 6.25
    expect(changePercent(0n, 5n)).toBe('-100.0');
    expect(changePercent(1n, 1_000_000n)).toBe('-100.0');
    expect(changePercent(999_999n, 1_000_000n)).toBe('0.0'); // -0.0001 rounds to zero without a minus sign
    expect(changePercent(5n, 0n)).toBeNull();
    expect(changePercent(0n, 0n)).toBeNull();
    expect(changePercent(null, 5n)).toBeNull();
    expect(changePercent(5n, null)).toBeNull();
  });

  it('builds metrics with decimal strings and explicit unavailable comparisons', () => {
    expect(moneyMetric(123_450n, 0n)).toEqual({ current: '1234.50', previous: '0.00', changePercent: null });
    expect(countMetric(3, 2)).toEqual({ current: 3, previous: 2, changePercent: '50.0' });
    expect(averageMetric(null, 1_000n)).toEqual({ current: null, previous: '10.00', changePercent: null });
    expect(averageMetric(1_500n, 1_000n)).toEqual({ current: '15.00', previous: '10.00', changePercent: '50.0' });
  });
});
