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
    <figure className="space-y-4">
      <figcaption id={titleId} className="sr-only">
        {title}
      </figcaption>
      {max === 0n ? (
        <p className="rounded-xl border border-dashed border-line px-4 py-10 text-center text-sm text-ink-muted">
          No paid sales in these days.
        </p>
      ) : (
        <div className="relative h-48 w-full" role="img" aria-labelledby={titleId}>
          <div className="absolute inset-0 flex items-end gap-px" aria-hidden="true">
            {days.map((day) => {
              const ratio = Number((cents(day.paidSales) * 1000n) / max) / 10;
              return (
                <div key={day.date} className="flex h-full flex-1 items-end" style={{ maxWidth: `${String(width)}%` }}>
                  <div
                    title={`${formatDay(day.date, fullDay)}: ${formatPrice(day.paidSales)}`}
                    className="w-full origin-bottom animate-fade-up rounded-t-md bg-brand-500/85 transition-[height] duration-500 ease-out motion-reduce:animate-none motion-reduce:transition-none dark:bg-brand-400/80"
                    style={{ height: `${String(Math.max(ratio, cents(day.paidSales) > 0n ? 1.5 : 0))}%` }}
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}
      <div className="flex text-xs text-ink-muted" aria-hidden="true">
        {days.map((day, index) => (
          <span key={day.date} className="flex-1 truncate text-center">
            {index % labelEvery === 0 || index === days.length - 1 ? formatDay(day.date) : ''}
          </span>
        ))}
      </div>
      <details className="group rounded-xl border border-line">
        <summary className="cursor-pointer rounded-xl px-4 py-2.5 text-sm font-medium text-brand-700 dark:text-brand-300">
          View sales as a table
        </summary>
        <DataTable
          className="m-3 max-h-72 overflow-y-auto"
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
