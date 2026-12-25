import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { FormField, TextInput } from '../components/ui/form-field';
import { Icon } from '../components/ui/icon';
import { PageHeader } from '../components/ui/page-header';
import { Spinner } from '../components/ui/spinner';
import { EmptyState } from '../components/ui/states';
import { formatPrice } from '../features/menu/money';
import {
  addBlockedReason,
  cart,
  centsToPrice,
  estimatedSubtotal,
  toCents,
  totalItems,
} from '../features/orders/cart-store';
import { MAX_INSTRUCTIONS_LENGTH, newTrackingToken } from '../features/orders/order-api';
import { OrderConfirmation } from '../features/orders/order-confirmation';
import { QuantityStepper } from '../features/orders/quantity-stepper';
import { TableBadge } from '../features/orders/table-badge';
import { trackedOrders } from '../features/orders/tracked-orders';
import { useGuestTable } from '../features/orders/use-guest-table';
import { customerMenuKey, useCustomerMenu, usePlaceOrder } from '../features/orders/use-orders';
import { ApiError } from '../lib/api-client';
import { cn } from '../lib/cn';

const NETWORK_MESSAGE =
  'We could not reach the restaurant, so your order is not confirmed yet. Please press "Place order" again - it will not be placed twice.';

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.status === null ? NETWORK_MESSAGE : error.message;
  return 'Something went wrong. Please try again.';
}

/**
 * F11 cart and order placement. Sends only dish ids, quantities and notes plus the table token and a per-submission
 * tracking token (D5) - never prices. The confirmation shows the server's own snapshot and total.
 */
export function CartPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { guest, table, invalid } = useGuestTable();
  const menu = useCustomerMenu();
  const place = usePlaceOrder();
  const [error, setError] = useState<string | null>(null);
  const [estimate, setEstimate] = useState<string | null>(null);
  // A removed line takes the focused control with it: move focus to the order summary instead of <body>.
  const summaryHeading = useRef<HTMLHeadingElement>(null);
  const focusSummary = useRef(false);
  useEffect(() => {
    if (!focusSummary.current) return;
    focusSummary.current = false;
    summaryHeading.current?.focus();
  });

  useEffect(() => {
    if (menu.data) cart.syncWithMenu(menu.data);
  }, [menu.data]);

  const available = menu.data ? new Set(menu.data.flatMap((c) => c.items.map((d) => d.id))) : null;
  const unavailable = available === null ? [] : guest.lines.filter((l) => !available.has(l.menuItemId));
  const count = totalItems(guest.lines);
  const canSubmit =
    guest.tableToken !== null && table.isSuccess && count > 0 && unavailable.length === 0 && !place.isPending;

  function submit() {
    const tableToken = guest.tableToken;
    if (tableToken === null || !canSubmit) return;
    setError(null);
    const lines = guest.lines;
    const trackingToken = cart.trackingToken(newTrackingToken);
    place.mutate(
      {
        tableToken,
        trackingToken,
        items: lines.map((l) => ({
          menuItemId: l.menuItemId,
          quantity: l.quantity,
          ...(l.instructions.trim() === '' ? {} : { instructions: l.instructions.trim() }),
        })),
      },
      {
        onSuccess: ({ order }) => {
          setEstimate(centsToPrice(lines.reduce((sum, l) => sum + toCents(l.price) * BigInt(l.quantity), 0n)));
          // F15: this phone keeps the reference so the guest can follow the order.
          trackedOrders.add(trackingToken, order.orderNumber);
          cart.orderPlaced(order);
        },
        onError: (failure) => {
          setError(errorMessage(failure));
          if (failure instanceof ApiError && failure.status === 404) cart.forgetTable();
          if (failure instanceof ApiError && failure.status === 409) {
            void queryClient.invalidateQueries({ queryKey: customerMenuKey });
          }
        },
      },
    );
  }

  function orderMore() {
    cart.dismissOrder();
    void navigate('/menu');
  }

  const header = (
    <PageHeader
      title="Your cart"
      eyebrow="Review and order"
      description="Check your dishes and quantities. The restaurant confirms the final total when you order."
      actions={table.data && !guest.lastOrder ? <TableBadge table={table.data} /> : null}
    />
  );

  if (guest.lastOrder && count === 0) {
    return (
      <div>
        {header}
        <OrderConfirmation order={guest.lastOrder} estimate={estimate} onOrderMore={orderMore} />
      </div>
    );
  }

  if (guest.tableToken === null) {
    return (
      <div>
        {header}
        <EmptyState
          className="mt-8"
          icon="qr"
          title={invalid || error ? 'Please scan your table again' : 'Scan your table to order'}
          description={
            error ?? 'Open the menu by scanning the QR code on your table. Your cart is linked to that table.'
          }
          action={
            <Link to="/menu" className="inline-flex min-h-11 items-center font-semibold text-brand-700 underline dark:text-brand-300">
              Browse the menu
            </Link>
          }
        />
      </div>
    );
  }

  if (count === 0) {
    return (
      <div>
        {header}
        <EmptyState
          className="mt-8"
          icon="cart"
          title="Your cart is empty"
          description="Add dishes from the menu to start your order."
          action={
            <Link to="/menu" className="inline-flex min-h-11 items-center font-semibold text-brand-700 underline dark:text-brand-300">
              Browse the menu
            </Link>
          }
        />
      </div>
    );
  }

  return (
    <div>
      {header}
      <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_19rem] lg:items-start">
        <ul aria-label="Cart items" className="space-y-3">
          {guest.lines.map((line) => {
            const gone = unavailable.includes(line);
            return (
              <li key={line.menuItemId} className="motion-safe:animate-fade-up">
                <Card className={cn('p-4', gone && 'border-danger/40 bg-danger/5')}>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h2 className="text-[0.9375rem] font-semibold">{line.name}</h2>
                      <p className="text-[0.8125rem] text-ink-muted tabular-nums">{formatPrice(line.price)} each</p>
                      {gone ? (
                        <p className="mt-1 text-sm font-medium text-danger">No longer available - please remove it.</p>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-2">
                      {gone ? null : (
                        <QuantityStepper
                          name={line.name}
                          quantity={line.quantity}
                          incrementBlocked={addBlockedReason(guest.lines, line.menuItemId)}
                          disabled={place.isPending}
                          onIncrement={() => {
                            cart.add({ id: line.menuItemId, name: line.name, price: line.price });
                          }}
                          onDecrement={() => {
                            if (line.quantity === 1) focusSummary.current = true;
                            cart.decrement(line.menuItemId);
                          }}
                        />
                      )}
                      <Button
                        variant="ghost"
                        // 44 px touch target on phones.
                        className="size-11 px-0 text-ink-muted hover:bg-danger/8 hover:text-danger"
                        aria-label={`Remove ${line.name} from cart`}
                        disabled={place.isPending}
                        onClick={() => {
                          focusSummary.current = true;
                          cart.remove(line.menuItemId);
                        }}
                      >
                        <Icon name="trash" className="size-4" />
                      </Button>
                    </div>
                  </div>
                  {gone ? null : (
                    <FormField
                      label={`Note for ${line.name} (optional)`}
                      hint={`${String(line.instructions.length)} / ${String(MAX_INSTRUCTIONS_LENGTH)}`}
                      className="mt-3"
                    >
                      <TextInput
                        value={line.instructions}
                        maxLength={MAX_INSTRUCTIONS_LENGTH}
                        placeholder="For example: less spicy, no onions"
                        disabled={place.isPending}
                        onChange={(event) => {
                          cart.setInstructions(line.menuItemId, event.target.value);
                        }}
                      />
                    </FormField>
                  )}
                </Card>
              </li>
            );
          })}
        </ul>

        <Card aria-labelledby="summary-title" className="p-4 sm:p-5 lg:sticky lg:top-20">
          <h2
            id="summary-title"
            ref={summaryHeading}
            tabIndex={-1}
            className="text-base font-semibold outline-none"
          >
            Order summary
          </h2>
          <p className="mt-3 flex justify-between border-t border-line pt-3 text-sm font-medium">
            <span>{count === 1 ? '1 item' : `${String(count)} items`}</span>
            <span className="tabular-nums">{formatPrice(estimatedSubtotal(guest.lines))}</span>
          </p>
          <p className="mt-1 text-xs text-ink-muted">Estimated - the restaurant confirms the final total.</p>
          {error ? (
            <p role="alert" className="mt-3 rounded-lg border border-danger/30 bg-danger/6 px-3 py-2 text-sm">
              {error}
            </p>
          ) : null}
          {unavailable.length > 0 ? (
            <p role="alert" className="mt-4 text-sm text-danger">
              Remove the dishes that are no longer available to continue.
            </p>
          ) : null}
          {table.isError && !invalid ? (
            <p role="alert" className="mt-4 text-sm text-danger">
              We could not check your table right now. Please try again in a moment.
            </p>
          ) : null}
          <Button className="mt-4 h-12 w-full text-[0.9375rem]" disabled={!canSubmit} onClick={submit}>
            {place.isPending ? (
              <span aria-hidden="true">
                <Spinner />
              </span>
            ) : null}
            {place.isPending ? 'Placing order…' : 'Place order'}
          </Button>
          <Link
            to="/menu"
            className="mt-1 flex min-h-11 items-center justify-center text-sm font-medium text-brand-700 underline-offset-4 hover:underline dark:text-brand-300"
          >
            Add more dishes
          </Link>
        </Card>
      </div>
    </div>
  );
}
