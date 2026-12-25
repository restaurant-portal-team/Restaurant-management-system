import { useEffect, useRef } from 'react';
import { Link } from 'react-router';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Icon } from '../../components/ui/icon';
import { formatPrice } from '../menu/money';
import { type PlacedOrder, tableName } from './order-api';

interface OrderConfirmationProps {
  order: PlacedOrder;
  /** The cart estimate at submission; a note explains when the server total differs (D7). */
  estimate: string | null;
  onOrderMore: () => void;
}

/** Shown after the server accepted the order (status PENDING). Values come only from the server response. */
export function OrderConfirmation({ order, estimate, onOrderMore }: OrderConfirmationProps) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);

  return (
    <Card className="mx-auto mt-6 max-w-xl text-center motion-safe:animate-fade-up">
      <span className="mx-auto grid size-14 place-items-center rounded-full bg-success/12 text-success ring-8 ring-success/5 motion-safe:animate-scale-in">
        <Icon name="checkCircle" className="size-8" />
      </span>
      <h2 ref={heading} tabIndex={-1} className="mt-4 font-display text-xl font-semibold tracking-[-0.01em] outline-none">
        Order #{order.orderNumber} placed
      </h2>
      <p className="mt-1 text-sm text-ink-muted">{tableName(order.table)} · Received - waiting for the kitchen to accept it.</p>

      <ul aria-label="Ordered dishes" className="mt-5 divide-y divide-line text-left text-sm">
        {order.items.map((item, index) => (
          <li key={`${item.name}-${String(index)}`} className="flex items-start justify-between gap-4 py-2.5">
            <span>
              <span className="font-medium">
                {item.quantity} × {item.name}
              </span>
              {item.instructions ? (
                <span className="mt-0.5 block text-[0.8125rem] text-ink-muted">Note: {item.instructions}</span>
              ) : null}
            </span>
            <span className="shrink-0 tabular-nums">{formatPrice(item.lineTotal)}</span>
          </li>
        ))}
      </ul>
      <p className="mt-3 flex justify-between border-t border-dashed border-line-strong pt-3 text-base font-semibold">
        <span>Total</span>
        <span className="tabular-nums">{formatPrice(order.subtotal)}</span>
      </p>
      {estimate !== null && estimate !== order.subtotal ? (
        <p role="note" className="mt-2 text-left text-sm text-ink-muted">
          The total differs from your cart estimate ({formatPrice(estimate)}) because the restaurant uses its current
          prices.
        </p>
      ) : null}
      <p className="mt-5 text-[0.8125rem] text-ink-muted">Please keep this order number if you need help from our staff.</p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-x-6 gap-y-3">
        <Button size="lg" onClick={onOrderMore}>
          <Icon name="plus" className="size-4" />
          Order more
        </Button>
        <Link
          to="/my-orders"
          className="inline-flex min-h-11 items-center font-semibold text-brand-700 underline dark:text-brand-300"
        >
          Track order
        </Link>
      </div>
    </Card>
  );
}
