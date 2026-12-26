import { Icon } from '../../components/ui/icon';
import { type OrderTable, tableName } from './order-api';

/** Shows which table the order goes to (verified by the server from the QR token). */
export function TableBadge({ table }: { table: OrderTable }) {
  return (
    <span className="inline-flex animate-fade-up items-center gap-2 rounded-full bg-brand-50 px-3 py-1.5 text-sm font-semibold text-brand-800 dark:bg-brand-900/40 dark:text-brand-100">
      <Icon name="table" className="size-4" />
      {tableName(table)}
    </span>
  );
}
