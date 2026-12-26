import { useId } from 'react';
import { DataTable } from '../../components/ui/data-table';
import { formatPrice } from '../menu/money';
import { formatDay, fullDay } from './format';

interface SalesDay {
  date: string;
  paidSales: string;
}


const cents = (amount: string): bigint => BigInt(amount.replace('.', ''));

/**
 * Daily paid sales as bars, with the same numbers as a table for screen readers and keyboard users. Bar heights are
 * drawing ratios only; every amount shown is the server's exact string.
 */
export function SalesChart({ days, title }: { days: SalesDay[]; title: string }) {
  const titleId = useId();
  const max = days.reduce((top, day) => (cents(day.paidSales) > top ? cents(day.paidSales) : top), 0n);
  const width = 100 / Math.max(days.length, 1);
  const labelEvery = Math.max(1, Math.ceil(days.length / 7));

  return (
    <figure className="min-w-0 space-y-3">
      <figcaption id={titleId} className="sr-only">
        {title}
      </figcaption>
      {max === 0n ? (
        <p className="rounded-lg border border-dashed border-line-strong px-4 py-10 text-center text-sm text-ink-muted">
          No paid sales in these days.
        </p>
      ) : (
        <div
          className="relative h-44 w-full bg-[repeating-linear-gradient(to_top,var(--line)_0_1px,transparent_1px_25%)]"
          role="img"
          aria-labelledby={titleId}
        >
          <div className="absolute inset-0 flex items-end gap-1 sm:gap-1.5" aria-hidden="true">
            {days.map((day) => {
              const ratio = Number((cents(day.paidSales) * 1000n) / max) / 10;
              return (
                <div key={day.date} className="flex h-full min-w-0 flex-1 items-end" style={{ maxWidth: `${String(width)}%` }}>
                  <div
                    title={`${formatDay(day.date, fullDay)}: ${formatPrice(day.paidSales)}`}
                    className="w-full origin-bottom animate-fade-up rounded-t-[4px] bg-gradient-to-t from-brand-600 to-brand-400 transition-[height,filter] duration-500 ease-out hover:brightness-110 motion-reduce:animate-none motion-reduce:transition-none dark:from-brand-500 dark:to-brand-300"
                    style={{ height: `${String(Math.max(ratio, cents(day.paidSales) > 0n ? 1.5 : 0))}%` }}
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}
      <div className="flex gap-1 text-[0.6875rem] text-ink-muted sm:gap-1.5" aria-hidden="true">
        {days.map((day, index) => (
          <span key={day.date} className="min-w-0 flex-1 truncate text-center">
            {index % labelEvery === 0 || index === days.length - 1 ? formatDay(day.date) : ''}
          </span>
        ))}
      </div>
      <details className="group rounded-lg border border-line">
        <summary className="cursor-pointer rounded-lg px-3 py-2 text-[0.8125rem] font-medium text-brand-700 transition-colors hover:bg-surface-sunken dark:text-brand-300">
          View sales as a table
        </summary>
        <DataTable
          className="m-2 max-h-72 overflow-y-auto shadow-none"
          caption={title}
          columns={[
            { key: 'day', header: 'Day', cell: (d) => formatDay(d.date, fullDay) },
            { key: 'sales', header: 'Paid sales', align: 'right', cell: (d) => formatPrice(d.paidSales) },
          ]}
          rows={days}
          getRowKey={(d) => d.date}
        />
      </details>
    </figure>
  );
}
