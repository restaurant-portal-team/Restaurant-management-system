const dayLabel = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
export const fullDay = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });

/** Business dates are plain calendar dates ("YYYY-MM-DD"): format them as such, never through the browser's zone. */
export const formatDay = (date: string, format = dayLabel) => format.format(new Date(`${date}T00:00:00Z`));

export function formatRange(from: string, to: string): string {
  return from === to ? formatDay(from, fullDay) : `${formatDay(from, fullDay)} – ${formatDay(to, fullDay)}`;
}
