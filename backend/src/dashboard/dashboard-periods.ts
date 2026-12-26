import {
  businessDayOf,
  firstOfMonth,
  formatPlainDate,
  parsePlainDate,
  startOfBusinessDay,
} from './business-time.js';

/**
 * F18 reporting periods and comparison windows (human-approved 2026-12-25). Every window is [start, end) in UTC.
 *
 * - Fixed periods: today, yesterday, last7 / last30 (the 7 / 30 business days ending today), thisMonth (1st of the month
 *   to now), previousMonth (the whole previous calendar month), custom (from..to inclusive, at most 92 days).
 * - Comparison: day-based periods compare with the same number of days immediately before; calendar-month periods with
 *   the previous calendar month.
 * - A period that contains today is incomplete: it ends now, and its comparison window is cut to the same elapsed
 *   length (never past its own end), so a partial day is not compared with a whole day.
 * - Custom dates in the future are rejected (400), not silently excluded.
 */
export const PERIODS = ['today', 'yesterday', 'last7', 'last30', 'thisMonth', 'previousMonth', 'custom'] as const;
export type PeriodKey = (typeof PERIODS)[number];
export const MAX_CUSTOM_DAYS = 92;
export const MIN_REPORT_DATE = '2020-01-01';

export const PERIOD_MESSAGES = {
  datesOnlyForCustom: 'from and to are allowed only with period=custom.',
  datesRequired: 'from and to are required with period=custom.',
  invalidDate: 'from and to must be real calendar dates in the format YYYY-MM-DD.',
  tooEarly: `from must not be before ${MIN_REPORT_DATE}.`,
  future: 'to must not be in the future.',
  reversed: 'from must not be after to.',
  tooLong: `A custom range can cover at most ${String(MAX_CUSTOM_DAYS)} days.`,
} as const;

export class PeriodError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PeriodError';
  }
}

export interface ReportWindow {
  /** First and last business day covered (inclusive). */
  from: string;
  to: string;
  start: Date;
  end: Date;
}

export interface ResolvedPeriod {
  key: PeriodKey;
  current: ReportWindow & { complete: boolean };
  previous: ReportWindow;
  /** SAME_ELAPSED_TIME: the comparison was cut to the elapsed length of the incomplete current period. */
  comparisonBasis: 'FULL_PERIOD' | 'SAME_ELAPSED_TIME';
  /** Today shows a separate seven-day trend; every other period charts exactly its own days. */
  chart: ReportWindow & { kind: 'SEVEN_DAY_TREND' | 'SELECTED_PERIOD'; days: string[] };
}

export interface PeriodInput {
  period?: PeriodKey | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

function days(from: number, to: number): string[] {
  const out: string[] = [];
  for (let day = from; day <= to; day += 1) out.push(formatPlainDate(day));
  return out;
}

function customRange(from: string | undefined, to: string | undefined, today: number): [number, number] {
  if (from === undefined || to === undefined) throw new PeriodError(PERIOD_MESSAGES.datesRequired);
  const fromDay = parsePlainDate(from);
  const toDay = parsePlainDate(to);
  if (fromDay === null || toDay === null) throw new PeriodError(PERIOD_MESSAGES.invalidDate);
  if (fromDay < (parsePlainDate(MIN_REPORT_DATE) ?? 0)) throw new PeriodError(PERIOD_MESSAGES.tooEarly);
  if (toDay > today) throw new PeriodError(PERIOD_MESSAGES.future);
  if (fromDay > toDay) throw new PeriodError(PERIOD_MESSAGES.reversed);
  if (toDay - fromDay + 1 > MAX_CUSTOM_DAYS) throw new PeriodError(PERIOD_MESSAGES.tooLong);
  return [fromDay, toDay];
}

function range(key: PeriodKey, input: PeriodInput, today: number): [number, number] {
  switch (key) {
    case 'today':
      return [today, today];
    case 'yesterday':
      return [today - 1, today - 1];
    case 'last7':
      return [today - 6, today];
    case 'last30':
      return [today - 29, today];
    case 'thisMonth':
      return [firstOfMonth(today), today];
    case 'previousMonth': {
      const thisMonth = firstOfMonth(today);
      return [firstOfMonth(thisMonth - 1), thisMonth - 1];
    }
    case 'custom':
      return customRange(input.from, input.to, today);
  }
}

/** Resolves the period at `now` in `timeZone`. Throws PeriodError (a 400) for any invalid combination. */
export function resolvePeriod(input: PeriodInput, now: Date, timeZone: string): ResolvedPeriod {
  const key = input.period ?? 'today';
  if (key !== 'custom' && (input.from !== undefined || input.to !== undefined)) {
    throw new PeriodError(PERIOD_MESSAGES.datesOnlyForCustom);
  }
  const today = businessDayOf(now, timeZone);
  const [fromDay, toDay] = range(key, input, today);
  const start = (day: number) => startOfBusinessDay(day, timeZone);

  const complete = toDay < today;
  const currentStart = start(fromDay);
  const currentEnd = complete ? start(toDay + 1) : now;

  const monthly = key === 'thisMonth' || key === 'previousMonth';
  const prevFrom = monthly ? firstOfMonth(fromDay - 1) : fromDay - (toDay - fromDay + 1);
  const prevStart = start(prevFrom);
  const prevFullEnd = currentStart;
  const prevEnd = complete
    ? prevFullEnd
    : new Date(Math.min(prevStart.getTime() + (currentEnd.getTime() - currentStart.getTime()), prevFullEnd.getTime()));
  const prevTo = prevEnd > prevStart ? businessDayOf(new Date(prevEnd.getTime() - 1), timeZone) : prevFrom;

  const chartFrom = key === 'today' ? today - 6 : fromDay;
  return {
    key,
    current: {
      from: formatPlainDate(fromDay),
      to: formatPlainDate(toDay),
      start: currentStart,
      end: currentEnd,
      complete,
    },
    previous: { from: formatPlainDate(prevFrom), to: formatPlainDate(prevTo), start: prevStart, end: prevEnd },
    comparisonBasis: complete ? 'FULL_PERIOD' : 'SAME_ELAPSED_TIME',
    chart: {
      kind: key === 'today' ? 'SEVEN_DAY_TREND' : 'SELECTED_PERIOD',
      from: formatPlainDate(chartFrom),
      to: formatPlainDate(toDay),
      start: start(chartFrom),
      end: currentEnd,
      days: days(chartFrom, toDay),
    },
  };
}
