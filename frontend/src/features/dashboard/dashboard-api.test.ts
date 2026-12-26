import { describe, expect, it } from 'vitest';
import { ApiError } from '../../lib/api-client';
import { customRangeError, dashboardPath, parseOwnerDashboard } from './dashboard-api';
import { isRetryable, retryDelay, shouldRetry } from './use-owner-dashboard';

const metric = (current: unknown, previous: unknown, changePercent: unknown = null) => ({
  current,
  previous,
  changePercent,
});
const win = { from: '2026-12-25', to: '2026-12-25', start: '2026-12-24T19:00:00.000Z', end: '2026-12-25T10:00:00.000Z' };

function valid(): Record<string, unknown> {
  return {
    generatedAt: '2026-12-25T10:00:00.000Z',
    timezone: 'Asia/Karachi',
    operational: {
      pendingOrders: 0,
      preparingOrders: 0,
      readyOrders: 0,
      servedUnpaidOrders: 0,
      lowStockIngredients: 0,
      outOfStockIngredients: 0,
      unreadStockAlerts: 0,
    },
    period: { key: 'today', ...win, complete: false, comparison: { ...win, basis: 'SAME_ELAPSED_TIME' } },
    financial: {
      paidSales: metric('0.00', '0.00'),
      discounts: metric('0.00', '0.00'),
      paidOrders: metric(0, 0),
      averagePaidOrderValue: metric(null, null),
      totalOrders: metric(0, 0),
      cancelledOrders: metric(0, 0),
    },
    salesChart: { kind: 'SEVEN_DAY_TREND', ...win, days: [{ date: '2026-12-25', paidSales: '0.00' }] },
    topDishes: [],
    recentOrders: [],
  };
}

describe('F18 dashboard API client', () => {
  it('accepts a well-formed response', () => {
    expect(parseOwnerDashboard(valid()).financial.averagePaidOrderValue.current).toBeNull();
  });

  it.each([
    ['a number instead of a money string', (b: Record<string, unknown>) => {
      b['financial'] = { ...(b['financial'] as object), paidSales: metric(1000, '0.00') };
    }],
    ['a float money string', (b: Record<string, unknown>) => {
      b['financial'] = { ...(b['financial'] as object), discounts: metric('1.005', '0.00') };
    }],
    ['a negative count', (b: Record<string, unknown>) => {
      b['operational'] = { ...(b['operational'] as object), pendingOrders: -1 };
    }],
    ['a fabricated Infinity change', (b: Record<string, unknown>) => {
      b['financial'] = { ...(b['financial'] as object), totalOrders: metric(3, 0, 'Infinity') };
    }],
    ['an unknown period', (b: Record<string, unknown>) => {
      b['period'] = { ...(b['period'] as object), key: 'week' };
    }],
    ['a missing section', (b: Record<string, unknown>) => {
      delete b['salesChart'];
    }],
    ['a bad chart date', (b: Record<string, unknown>) => {
      b['salesChart'] = { ...(b['salesChart'] as object), days: [{ date: '25/12/2026', paidSales: '0.00' }] };
    }],
  ])('refuses %s', (_name, spoil) => {
    const body = valid();
    spoil(body);
    expect(() => parseOwnerDashboard(body)).toThrow(ApiError);
  });

  it('builds the request path with encoded parameters only', () => {
    expect(dashboardPath({ period: 'last30' })).toBe('/dashboard/owner?period=last30');
    expect(dashboardPath({ period: 'custom', from: '2026-01-01', to: '2026-01-31' })).toBe(
      '/dashboard/owner?period=custom&from=2026-01-01&to=2026-01-31',
    );
  });

  it('checks custom ranges like the server (feedback only)', () => {
    expect(customRangeError('2026-01-01', '2026-04-02', '2026-12-25')).toBeNull(); // 92 days
    expect(customRangeError('2026-01-01', '2026-04-03', '2026-12-25')).toMatch(/at most 92 days/);
    expect(customRangeError('2026-12-02', '2026-12-01', '2026-12-25')).toMatch(/must not be after/);
    expect(customRangeError('2026-12-20', '2026-12-26', '2026-12-25')).toMatch(/future/);
    expect(customRangeError('', '2026-12-01', '2026-12-25')).toMatch(/Choose/);
  });

  it('retries only network, rate-limit and server errors, with growing delays', () => {
    expect(isRetryable(new ApiError('x', null))).toBe(true);
    expect(isRetryable(new ApiError('x', 503))).toBe(true);
    expect(isRetryable(new ApiError('x', 429))).toBe(true);
    for (const status of [400, 401, 403, 404]) expect(isRetryable(new ApiError('x', status))).toBe(false);
    expect(isRetryable(new Error('parse'))).toBe(false);
    expect(shouldRetry(2, new ApiError('x', 503))).toBe(true);
    expect(shouldRetry(3, new ApiError('x', 503))).toBe(false);
    expect(retryDelay(0, new ApiError('x', 503))).toBe(2_000);
    expect(retryDelay(2, new ApiError('x', 503))).toBe(8_000);
    expect(retryDelay(0, new ApiError('x', 429))).toBe(15_000);
    expect(retryDelay(10, new ApiError('x', 429))).toBe(60_000);
  });
});
