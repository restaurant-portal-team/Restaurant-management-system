import { businessDayOf, formatPlainDate, parsePlainDate, startOfBusinessDay } from './business-time.js';
import { MAX_CUSTOM_DAYS, PERIOD_MESSAGES, PeriodError, resolvePeriod } from './dashboard-periods.js';

const PKT = 'Asia/Karachi';
// 15:00 in Karachi (UTC+5) on 2026-12-25.
const NOW = new Date('2026-12-25T10:00:00.000Z');
const iso = (d: Date) => d.toISOString();

function rejects(input: Parameters<typeof resolvePeriod>[0], message: string, now = NOW) {
  expect(() => resolvePeriod(input, now, PKT)).toThrow(new PeriodError(message));
}

describe('F18 business calendar', () => {
  it('parses only real calendar dates, including leap days', () => {
    expect(formatPlainDate(parsePlainDate('2024-02-29') ?? -1)).toBe('2024-02-29');
    for (const bad of ['2025-02-29', '2026-02-30', '2026-13-01', '2026-00-10', '2026-04-31', '26-01-01', '2026-1-1', '']) {
      expect(parsePlainDate(bad)).toBeNull();
    }
  });

  it('uses the business zone for midnight, not UTC or the machine zone', () => {
    expect(formatPlainDate(businessDayOf(new Date('2026-12-25T18:59:59.999Z'), PKT))).toBe('2026-12-25');
    expect(formatPlainDate(businessDayOf(new Date('2026-12-25T19:00:00.000Z'), PKT))).toBe('2026-12-26');
    expect(formatPlainDate(businessDayOf(new Date('2026-12-25T19:00:00.000Z'), 'UTC'))).toBe('2026-12-25');
    expect(iso(startOfBusinessDay(parsePlainDate('2027-01-01') ?? 0, PKT))).toBe('2026-12-31T19:00:00.000Z');
  });

  it('finds local midnight across daylight saving changes in other zones', () => {
    const day = (text: string) => parsePlainDate(text) ?? 0;
    expect(iso(startOfBusinessDay(day('2026-03-08'), 'America/New_York'))).toBe('2026-03-08T05:00:00.000Z');
    expect(iso(startOfBusinessDay(day('2026-03-09'), 'America/New_York'))).toBe('2026-03-09T04:00:00.000Z');
    expect(iso(startOfBusinessDay(day('2026-10-25'), 'Europe/London'))).toBe('2026-10-24T23:00:00.000Z');
    expect(iso(startOfBusinessDay(day('2026-10-26'), 'Europe/London'))).toBe('2026-10-26T00:00:00.000Z');
  });
});

describe('F18 reporting periods', () => {
  it('today: from local midnight to now, compared with yesterday up to the same time, plus a 7-day trend', () => {
    const p = resolvePeriod({}, NOW, PKT);
    expect(p.key).toBe('today');
    expect(p.current).toEqual({
      from: '2026-12-25',
      to: '2026-12-25',
      start: new Date('2026-12-24T19:00:00.000Z'),
      end: NOW,
      complete: false,
    });
    expect(p.comparisonBasis).toBe('SAME_ELAPSED_TIME');
    expect(p.previous).toEqual({
      from: '2026-12-24',
      to: '2026-12-24',
      start: new Date('2026-12-23T19:00:00.000Z'),
      end: new Date('2026-12-24T10:00:00.000Z'),
    });
    expect(p.chart.kind).toBe('SEVEN_DAY_TREND');
    expect(p.chart.days).toEqual([
      '2026-12-19',
      '2026-12-20',
      '2026-12-21',
      '2026-12-22',
      '2026-12-23',
      '2026-12-24',
      '2026-12-25',
    ]);
    expect(iso(p.chart.start)).toBe('2026-12-18T19:00:00.000Z');
    expect(p.chart.end).toEqual(NOW);
  });

  it('rolls over at Karachi midnight (19:00 UTC)', () => {
    expect(resolvePeriod({}, new Date('2026-12-25T18:59:59.999Z'), PKT).current.from).toBe('2026-12-25');
    const next = resolvePeriod({}, new Date('2026-12-25T19:00:00.000Z'), PKT);
    expect(next.current.from).toBe('2026-12-26');
    // At exactly midnight nothing has elapsed: both windows are empty, never negative.
    expect(next.current.start).toEqual(next.current.end);
    expect(next.previous.start).toEqual(next.previous.end);
  });

  it('yesterday is complete and compared with the whole day before', () => {
    const p = resolvePeriod({ period: 'yesterday' }, NOW, PKT);
    expect(p.current).toMatchObject({ from: '2026-12-24', to: '2026-12-24', complete: true });
    expect(iso(p.current.start)).toBe('2026-12-23T19:00:00.000Z');
    expect(iso(p.current.end)).toBe('2026-12-24T19:00:00.000Z');
    expect(p.previous).toMatchObject({ from: '2026-12-23', to: '2026-12-23' });
    expect(iso(p.previous.end)).toBe('2026-12-23T19:00:00.000Z');
    expect(p.comparisonBasis).toBe('FULL_PERIOD');
    expect(p.chart).toMatchObject({ kind: 'SELECTED_PERIOD', days: ['2026-12-24'] });
  });

  it('last 7 / last 30 days end today and compare with the same elapsed time just before', () => {
    const week = resolvePeriod({ period: 'last7' }, NOW, PKT);
    expect(week.current).toMatchObject({ from: '2026-12-19', to: '2026-12-25', complete: false });
    expect(week.previous).toMatchObject({ from: '2026-12-12', to: '2026-12-18' });
    expect(iso(week.previous.start)).toBe('2026-12-11T19:00:00.000Z');
    expect(iso(week.previous.end)).toBe('2026-12-18T10:00:00.000Z');
    expect(week.chart.days).toHaveLength(7);

    const month = resolvePeriod({ period: 'last30' }, NOW, PKT);
    expect(month.current).toMatchObject({ from: '2026-11-26', to: '2026-12-25' });
    expect(month.previous).toMatchObject({ from: '2026-10-27', to: '2026-11-25' });
    expect(month.chart.days).toHaveLength(30);
  });

  it('this month compares with the previous month up to the same elapsed time, capped at its end', () => {
    const p = resolvePeriod({ period: 'thisMonth' }, NOW, PKT);
    expect(p.current).toMatchObject({ from: '2026-12-01', to: '2026-12-25' });
    expect(p.previous).toMatchObject({ from: '2026-11-01', to: '2026-11-25' });
    expect(iso(p.previous.end)).toBe('2026-11-25T10:00:00.000Z');

    // 31 March: the elapsed time is longer than February, so the comparison stops at the end of February.
    const march = resolvePeriod({ period: 'thisMonth' }, new Date('2026-03-31T10:00:00.000Z'), PKT);
    expect(march.previous).toMatchObject({ from: '2026-02-01', to: '2026-02-28' });
    expect(iso(march.previous.end)).toBe(iso(march.current.start));
  });

  it('previous month is a whole calendar month across a year boundary and in a leap year', () => {
    const jan = resolvePeriod({ period: 'previousMonth' }, new Date('2027-01-10T10:00:00.000Z'), PKT);
    expect(jan.current).toMatchObject({ from: '2026-12-01', to: '2026-12-31', complete: true });
    expect(jan.previous).toMatchObject({ from: '2026-11-01', to: '2026-11-30' });
    expect(iso(jan.current.end)).toBe('2026-12-31T19:00:00.000Z');
    expect(jan.chart.days).toHaveLength(31);

    const leap = resolvePeriod({ period: 'previousMonth' }, new Date('2024-03-15T10:00:00.000Z'), PKT);
    expect(leap.current).toMatchObject({ from: '2024-02-01', to: '2024-02-29' });
    expect(leap.previous).toMatchObject({ from: '2024-01-01', to: '2024-01-31' });
  });

  it('custom: inclusive dates, compared with the same number of days immediately before', () => {
    const p = resolvePeriod({ period: 'custom', from: '2024-02-28', to: '2024-03-01' }, NOW, PKT);
    expect(p.current).toMatchObject({ from: '2024-02-28', to: '2024-03-01', complete: true });
    expect(p.chart.days).toEqual(['2024-02-28', '2024-02-29', '2024-03-01']);
    expect(p.previous).toMatchObject({ from: '2024-02-25', to: '2024-02-27' });
    expect(iso(p.previous.end)).toBe(iso(p.current.start));
  });

  it('custom ending today is incomplete and uses the same elapsed time', () => {
    const p = resolvePeriod({ period: 'custom', from: '2026-12-24', to: '2026-12-25' }, NOW, PKT);
    expect(p.current.complete).toBe(false);
    expect(p.current.end).toEqual(NOW);
    expect(p.comparisonBasis).toBe('SAME_ELAPSED_TIME');
    expect(p.previous).toMatchObject({ from: '2026-12-22', to: '2026-12-23' });
    expect(iso(p.previous.end)).toBe('2026-12-23T10:00:00.000Z');
  });

  it(`accepts exactly ${String(MAX_CUSTOM_DAYS)} days and rejects one more`, () => {
    expect(resolvePeriod({ period: 'custom', from: '2026-09-25', to: '2026-12-25' }, NOW, PKT).chart.days).toHaveLength(
      92,
    );
    rejects({ period: 'custom', from: '2026-09-24', to: '2026-12-25' }, PERIOD_MESSAGES.tooLong);
  });

  it('rejects invalid custom ranges and dates with fixed periods', () => {
    rejects({ period: 'custom', from: '2026-12-01' }, PERIOD_MESSAGES.datesRequired);
    rejects({ period: 'custom', to: '2026-12-01' }, PERIOD_MESSAGES.datesRequired);
    rejects({ period: 'custom', from: '2025-02-29', to: '2025-03-01' }, PERIOD_MESSAGES.invalidDate);
    rejects({ period: 'custom', from: '2026-12-10', to: '2026-12-01' }, PERIOD_MESSAGES.reversed);
    rejects({ period: 'custom', from: '2026-12-20', to: '2026-12-26' }, PERIOD_MESSAGES.future);
    rejects({ period: 'custom', from: '2019-12-31', to: '2020-01-02' }, PERIOD_MESSAGES.tooEarly);
    rejects({ period: 'today', from: '2026-12-01' }, PERIOD_MESSAGES.datesOnlyForCustom);
    rejects({ to: '2026-12-01' }, PERIOD_MESSAGES.datesOnlyForCustom);
  });

  it('judges "future" by the business day: 23:30 in Karachi is already the next day', () => {
    const lateEvening = new Date('2026-12-25T18:30:00.000Z');
    expect(resolvePeriod({ period: 'custom', from: '2026-12-25', to: '2026-12-25' }, lateEvening, PKT).current.to).toBe(
      '2026-12-25',
    );
    rejects({ period: 'custom', from: '2026-12-26', to: '2026-12-26' }, PERIOD_MESSAGES.future, lateEvening);
    const afterMidnight = new Date('2026-12-25T19:30:00.000Z');
    expect(resolvePeriod({ period: 'custom', from: '2026-12-26', to: '2026-12-26' }, afterMidnight, PKT).current.from).toBe(
      '2026-12-26',
    );
  });
});
