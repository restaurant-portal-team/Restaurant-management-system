import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';

export interface Column<Row> {
  /** Stable key for React. */
  key: string;
  header: string;
  cell: (row: Row) => ReactNode;
  align?: 'left' | 'right';
  className?: string;
}

interface DataTableProps<Row> {
  /** Visible caption (also the accessible name). */
  caption: string;
  columns: readonly Column<Row>[];
  rows: readonly Row[];
  getRowKey: (row: Row) => string;
  /** Rendered instead of the table when there are no rows (below the toolbar when there is one). */
  empty?: ReactNode;
  /** Filters/search shown above the table, inside the same card. */
  toolbar?: ReactNode;
  /** Right-aligned header actions next to the caption. */
  actions?: ReactNode;
  /** Keep the first column visible while the table scrolls horizontally (data-heavy owner tables). */
  stickyFirstColumn?: boolean;
  /** Keep the caption for assistive technology only (when a visible section heading already says the same). */
  captionHidden?: boolean;
  className?: string;
}

const HOVER_ROW = 'hover:bg-[color-mix(in_oklab,var(--surface-sunken)_55%,var(--surface-raised))]';
const HOVER_STICKY = 'group-hover:bg-[color-mix(in_oklab,var(--surface-sunken)_55%,var(--surface-raised))]';
const HEAD_BG = 'bg-[color-mix(in_oklab,var(--surface-sunken)_70%,var(--surface-raised))]';

/**
 * Semantic table with contained horizontal scroll (the page itself never scrolls sideways). Rows always come from
 * the API, never from sample data. Sticky first column (from 640 px; on phones it would cover the view): opaque backgrounds so scrolled cells never show through,
 * and scroll-padding so a focused control is scrolled clear of it.
 */
export function DataTable<Row>({
  caption,
  columns,
  rows,
  getRowKey,
  empty,
  toolbar,
  actions,
  stickyFirstColumn = false,
  captionHidden = false,
  className,
}: DataTableProps<Row>) {
  const showEmpty = rows.length === 0 && empty !== undefined;
  if (showEmpty && toolbar === undefined && actions === undefined) return <>{empty}</>;
  const sticky = (index: number) => stickyFirstColumn && index === 0;

  return (
    <div
      className={cn(
        'min-w-0 overflow-hidden rounded-(--radius-card) border border-line bg-surface-raised shadow-(--shadow-card)',
        className,
      )}
    >
      {toolbar !== undefined || actions !== undefined ? (
        <div className="flex flex-col gap-3 border-b border-line px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          {toolbar === undefined ? <span aria-hidden="true" /> : <div className="min-w-0 flex-1">{toolbar}</div>}
          {actions === undefined ? null : <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
        </div>
      ) : null}
      {showEmpty ? (
        <div className="p-3 [&>*]:border-0 [&>*]:shadow-none">{empty}</div>
      ) : (
        // relative: absolutely positioned descendants (sr-only hints) are clipped here instead of widening the page.
        <div className={cn('relative overflow-x-auto', stickyFirstColumn && 'sm:scroll-pl-52')}>
          <table className="w-full min-w-max border-collapse text-[0.8125rem]">
            <caption className={captionHidden ? 'sr-only' : 'px-4 pt-3.5 pb-2.5 text-left text-sm font-semibold'}>
              {caption}
            </caption>
            <thead>
              <tr className={cn('border-y border-line text-xs text-ink-muted', HEAD_BG)}>
                {columns.map((column, index) => (
                  <th
                    key={column.key}
                    scope="col"
                    className={cn(
                      'px-4 py-2 font-medium whitespace-nowrap',
                      sticky(index) && cn('sm:sticky sm:left-0 sm:z-[1] sm:shadow-[inset_-1px_0_0_var(--line)]', HEAD_BG),
                      column.align === 'right' ? 'text-right' : 'text-left',
                      column.className,
                    )}
                  >
                    {column.header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={getRowKey(row)}
                  className={cn('group border-b border-line transition-colors last:border-b-0', HOVER_ROW)}
                >
                  {columns.map((column, index) => (
                    <td
                      key={column.key}
                      className={cn(
                        'px-4 py-2.5',
                        column.align === 'right' ? 'text-right tabular-nums' : 'text-left',
                        sticky(index) &&
                          cn(
                            'bg-surface-raised sm:sticky sm:left-0 sm:z-[1] sm:shadow-[inset_-1px_0_0_var(--line)]',
                            HOVER_STICKY,
                          ),
                        column.className,
                      )}
                    >
                      {column.cell(row)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
