/**
 * F18 business calendar (human-approved 2026-12-25). A business day is a calendar date in BUSINESS_TIMEZONE (default
 * Asia/Karachi), never the browser's or the server machine's zone. Days are handled as whole "epoch days" (days since
 * 1970-01-01) so date arithmetic needs no time zone; only the conversion to and from instants uses the zone.
 * Database windows are always [start, end): inclusive start, exclusive end, as UTC instants (timestamptz).
 */
export const DAY_MS = 86_400_000;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let cached = formatters.get(timeZone);
  if (cached === undefined) {
    cached = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, cached);
  }
  return cached;
}

/** The zone's UTC offset (local minus UTC, in ms) at `instant`. */
export function zoneOffsetMs(instant: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(instant))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  const { year = 1970, month = 1, day = 1, hour = 0, minute = 0, second = 0 } = parts;
  const local = Date.UTC(year, month - 1, day, hour === 24 ? 0 : hour, minute, second);
  return local - Math.floor(instant / 1000) * 1000;
}

/** "YYYY-MM-DD" -> epoch day, or null if it is not a real calendar date (e.g. 2026-02-30 or 2025-02-29). */
export function parsePlainDate(text: string): number | null {
  const match = DATE_PATTERN.exec(text);
  if (match === null) return null;
  const [, y = '', m = '', d = ''] = match;
  const ms = Date.UTC(Number(y), Number(m) - 1, Number(d));
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== Number(y) ||
    check.getUTCMonth() !== Number(m) - 1 ||
    check.getUTCDate() !== Number(d)
  ) {
    return null;
  }
  return ms / DAY_MS;
}

/** Epoch day -> "YYYY-MM-DD". */
export function formatPlainDate(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** The business day that contains `instant`. */
export function businessDayOf(instant: Date, timeZone: string): number {
  const ms = instant.getTime();
  return Math.floor((ms + zoneOffsetMs(ms, timeZone)) / DAY_MS);
}

/**
 * The instant at which business day `day` starts (local midnight). A second pass corrects the offset when a daylight
 * saving change lies between UTC midnight and local midnight. Asia/Karachi has no daylight saving time.
 */
export function startOfBusinessDay(day: number, timeZone: string): Date {
  const guess = day * DAY_MS;
  const first = guess - zoneOffsetMs(guess, timeZone);
  const second = guess - zoneOffsetMs(first, timeZone);
  return new Date(second);
}

/** First day of the calendar month that contains `day`. */
export function firstOfMonth(day: number): number {
  const date = new Date(day * DAY_MS);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / DAY_MS;
}
