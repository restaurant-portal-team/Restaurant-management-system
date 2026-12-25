import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { Card } from '../components/ui/card';
import { Icon } from '../components/ui/icon';
import { PageHeader } from '../components/ui/page-header';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/states';
import { DishThumbnail } from '../features/images/dish-thumbnail';
import { formatPrice } from '../features/menu/money';
import { addBlockedReason, cart, estimatedSubtotal, totalItems } from '../features/orders/cart-store';
import type { PublicDish } from '../features/orders/order-api';
import { focusButtonByLabel } from '../features/orders/focus-button';
import { QuantityStepper } from '../features/orders/quantity-stepper';
import { TableBadge } from '../features/orders/table-badge';
import { isMalformedTableHash, tokenFromHash, useGuestTable } from '../features/orders/use-guest-table';
import { useCustomerMenu } from '../features/orders/use-orders';
import { cn } from '../lib/cn';

const itemsText = (count: number): string => (count === 1 ? '1 item' : `${String(count)} items`);

function scrollToCategory(id: string): void {
  try {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    document.getElementById(`category-${id}`)?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  } catch {
    // Older browsers / test DOMs without matchMedia or scrollIntoView: the section stays reachable by scrolling.
  }
}

function MenuSkeleton() {
  return (
    <div aria-hidden="true" className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {[0, 1, 2, 3].map((i) => (
        <Skeleton key={i} className="h-36" />
      ))}
    </div>
  );
}

function TableNotice({ state }: { state: 'none' | 'invalid' | 'error' }) {
  const text =
    state === 'invalid'
      ? 'This table link is not valid any more. Please scan the QR code on your table again.'
      : state === 'error'
        ? 'We could not check your table right now. Please try again in a moment.'
        : 'Scan the QR code on your table to order. You can still browse the menu.';
  return (
    <p
      role={state === 'none' ? 'note' : 'alert'}
      className={cn(
        'mt-4 flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm',
        state === 'none' ? 'border-line bg-surface-sunken text-ink-muted' : 'border-danger/30 bg-danger/6 text-ink',
      )}
    >
      <Icon name={state === 'none' ? 'qr' : 'alert'} className="mt-0.5 size-5 shrink-0" />
      {text}
    </p>
  );
}

/**
 * F11 customer menu (guest, decision A2). The table comes ONLY from the QR token, which the server verifies; the cart
 * (sessionStorage, D8) holds dish ids and quantities - prices shown are estimates and the server recalculates (D7).
 */
export function CustomerMenuPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const hashToken = tokenFromHash(location.hash);
  const { guest, table, invalid } = useGuestTable();
  const menu = useCustomerMenu();
  const [announcement, setAnnouncement] = useState('');
  // Add <-> stepper swaps the focused control: keep keyboard focus on the dish (runs after every render).
  const focusNext = useRef<string | null>(null);
  useEffect(() => {
    if (focusNext.current !== null && focusButtonByLabel(focusNext.current)) focusNext.current = null;
  });

  // Keep the token out of the address bar once it is stored for this tab (shared screenshots, history).
  const malformedHash = isMalformedTableHash(location.hash);
  useEffect(() => {
    if (hashToken === null && !malformedHash) return;
    if (hashToken === null) cart.forgetTable();
    else cart.setTable(hashToken);
    void navigate('/menu', { replace: true });
  }, [hashToken, malformedHash, navigate]);

  useEffect(() => {
    if (menu.data) cart.syncWithMenu(menu.data);
  }, [menu.data]);

  const canOrder = table.isSuccess && guest.tableToken !== null;
  const count = totalItems(guest.lines);
  const quantityOf = (id: string) => guest.lines.find((l) => l.menuItemId === id)?.quantity ?? 0;

  function add(dish: PublicDish) {
    if (quantityOf(dish.id) === 0) focusNext.current = `One more ${dish.name}`;
    cart.add(dish);
    setAnnouncement(`${dish.name} added. ${itemsText(totalItems(cart.get().lines))} in your cart.`);
  }
  function less(dish: PublicDish) {
    if (quantityOf(dish.id) === 1) focusNext.current = `Add ${dish.name}`;
    cart.decrement(dish.id);
    setAnnouncement(`${dish.name} updated. ${itemsText(totalItems(cart.get().lines))} in your cart.`);
  }

  const tableState = invalid
    ? 'invalid'
    : guest.tableToken === null && hashToken === null
      ? 'none'
      : table.isError
        ? 'error'
        : null;

  return (
    <div className={cn(count > 0 && 'pb-28')}>
      <PageHeader
        title="Menu"
        eyebrow="Order from your table"
        description="Choose your dishes, then review your cart and place the order."
        actions={table.data ? <TableBadge table={table.data} /> : null}
      />
      {tableState ? <TableNotice state={tableState} /> : null}

      {guest.lastOrder && count === 0 ? (
        <p role="status" className="mt-4 flex flex-wrap items-center gap-2 rounded-xl border border-success/25 bg-success/10 px-3.5 py-2.5 text-sm">
          <Icon name="checkCircle" className="size-5 text-success" />
          Order #{guest.lastOrder.orderNumber} was sent to the kitchen.
          <Link to="/cart" className="font-semibold text-brand-700 underline dark:text-brand-300">
            View order
          </Link>
        </p>
      ) : null}

      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>

      {menu.isPending ? (
        <MenuSkeleton />
      ) : menu.isError ? (
        <ErrorState
          className="mt-6"
          message="The menu could not be loaded. Please check your connection."
          onRetry={() => {
            void menu.refetch();
          }}
        />
      ) : menu.data.length === 0 ? (
        <EmptyState
          className="mt-6"
          icon="menuBook"
          title="The menu is being prepared"
          description="Please check back in a few minutes or ask a staff member."
        />
      ) : (
        <>
          <nav
            aria-label="Menu categories"
            className="sticky top-[var(--guest-header-h,4.5rem)] z-20 -mx-4 mt-5 overflow-x-auto bg-surface/90 px-4 py-2 backdrop-blur-md sm:mx-0 sm:px-0"
          >
            <ul className="flex gap-2">
              {menu.data.map((category) => (
                <li key={category.id}>
                  <button
                    type="button"
                    className="min-h-11 rounded-full border border-line bg-surface-raised px-4 text-sm font-medium whitespace-nowrap shadow-xs transition-colors hover:border-brand-300 hover:text-brand-800 active:bg-surface-sunken dark:hover:border-brand-700 dark:hover:text-brand-200"
                    onClick={() => {
                      scrollToCategory(category.id);
                    }}
                  >
                    {category.name}
                  </button>
                </li>
              ))}
            </ul>
          </nav>

          {menu.data.map((category, sectionIndex) => (
            <section
              key={category.id}
              id={`category-${category.id}`}
              aria-labelledby={`category-${category.id}-title`}
              className="mt-6 scroll-mt-[calc(var(--guest-header-h,4.5rem)+4.5rem)]"
            >
              <h2 id={`category-${category.id}-title`} className="font-display text-lg font-semibold tracking-[-0.01em]">
                {category.name}
              </h2>
              <ul className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {category.items.map((dish, index) => {
                  const quantity = quantityOf(dish.id);
                  const blocked = addBlockedReason(guest.lines, dish.id);
                  return (
                    <li
                      key={dish.id}
                      className="motion-safe:animate-fade-up"
                      style={{ animationDelay: `${String(Math.min(sectionIndex * 2 + index, 10) * 40)}ms` }}
                    >
                      <Card
                        className={cn(
                          'flex h-full flex-col gap-3 overflow-hidden p-4 transition-[border-color,box-shadow] duration-200',
                          'hover:border-line-strong',
                          quantity > 0 && 'border-brand-400 shadow-(--shadow-pop) ring-1 ring-brand-400/40',
                        )}
                      >
                        {dish.imageUrl ? (
                          // Maintenance Phase 3: published dish photo (lazy); dishes without one keep the text card.
                          <DishThumbnail
                            url={dish.imageUrl}
                            className="-mx-4 -mt-4 aspect-[4/3] w-[calc(100%+2rem)] rounded-none rounded-t-(--radius-card)"
                          />
                        ) : null}
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <h3 className="text-[0.9375rem] font-semibold text-balance">{dish.name}</h3>
                            {dish.description ? (
                              <p className="mt-0.5 line-clamp-3 text-[0.8125rem] text-pretty text-ink-muted">{dish.description}</p>
                            ) : null}
                          </div>
                          <p className="shrink-0 text-[0.9375rem] font-semibold text-brand-700 tabular-nums dark:text-brand-300">
                            {formatPrice(dish.price)}
                          </p>
                        </div>
                        <div className="mt-auto flex justify-end">
                          {!canOrder ? null : quantity === 0 ? (
                            <button
                              type="button"
                              onClick={() => {
                                add(dish);
                              }}
                              disabled={blocked !== null}
                              title={blocked ?? undefined}
                              aria-label={`Add ${dish.name}`}
                              className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-brand-600 px-4 text-sm font-semibold text-white shadow-xs transition-[background-color,transform] duration-150 hover:bg-brand-700 active:scale-95 disabled:cursor-not-allowed disabled:bg-brand-300 motion-reduce:active:scale-100 dark:disabled:bg-brand-900"
                            >
                              <Icon name="plus" className="size-4" />
                              Add
                            </button>
                          ) : (
                            <QuantityStepper
                              name={dish.name}
                              quantity={quantity}
                              incrementBlocked={blocked}
                              onIncrement={() => {
                                add(dish);
                              }}
                              onDecrement={() => {
                                less(dish);
                              }}
                            />
                          )}
                        </div>
                      </Card>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </>
      )}

      {count > 0 && canOrder ? (
        <>
        {/* Room under the last dish so the floating cart bar never covers its Add button. */}
        <div aria-hidden="true" className="h-20" />
        <div className="fixed inset-x-0 bottom-4 z-30 flex justify-center px-4">
          <Link
            to="/cart"
            className="flex min-h-14 w-full max-w-md animate-fade-up items-center justify-between gap-4 rounded-xl bg-ink px-4 py-3 text-surface shadow-xl ring-1 ring-black/5 transition-transform duration-200 hover:-translate-y-0.5 active:scale-[0.99] motion-reduce:hover:translate-y-0"
          >
            <span className="flex items-center gap-3">
              <span
                key={count}
                className="grid size-8 place-items-center rounded-full bg-brand-500 text-sm font-bold text-white motion-safe:animate-fade-up"
              >
                {count}
              </span>
              <span className="font-semibold">View cart</span>
            </span>
            <span className="tabular-nums">{formatPrice(estimatedSubtotal(guest.lines))}</span>
          </Link>
        </div>
        </>
      ) : null}
    </div>
  );
}
