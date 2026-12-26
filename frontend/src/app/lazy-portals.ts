import { type ComponentType, lazy, type LazyExoticComponent } from 'react';
import type { ShellKind } from './navigation';

/*
 * Maintenance Phase 6 (D1): route-level code splitting without new dependencies. The authentication pages stay in the
 * entry chunk; every portal is a separate chunk loaded through React.lazy inside the route element. A staff portal
 * chunk is therefore requested only after RequireAuth has admitted a session with that role (React Router's route
 * `lazy` would download the matched branch before the guard renders). Chunk failures reach RouteErrorPage.
 */
export interface PageProps {
  title?: string;
}
type PortalModule = Record<string, ComponentType<PageProps> | undefined>;

const portalLoaders: Record<ShellKind, () => Promise<PortalModule>> = {
  OWNER: () => import('./portals/owner') as Promise<PortalModule>,
  KITCHEN_STAFF: () => import('./portals/kitchen') as Promise<PortalModule>,
  WAITER: () => import('./portals/waiter') as Promise<PortalModule>,
  CUSTOMER: () => import('./portals/customer'),
};

export const PAGE_EXPORTS: Record<string, string> = {
  tables: 'TablesPage',
  ingredients: 'IngredientsPage',
  adjustments: 'StockAdjustmentsPage',
  history: 'StockHistoryPage',
  menu: 'MenuPage',
  'customer-menu': 'CustomerMenuPage',
  cart: 'CartPage',
  'kitchen-new': 'KitchenNewOrdersPage',
  'kitchen-preparing': 'KitchenPreparingPage',
  'kitchen-ready': 'KitchenReadyPage',
  'waiter-ready': 'WaiterReadyPage',
  'owner-orders': 'OwnerOrdersPage',
  'kitchen-history': 'KitchenHistoryPage',
  'waiter-active': 'WaiterActivePage',
  'waiter-served': 'WaiterServedPage',
  'my-orders': 'MyOrdersPage',
  billing: 'BillingPage',
  'low-stock': 'LowStockPage',
  'owner-dashboard': 'OwnerDashboardPage',
  'kitchen-dashboard': 'KitchenDashboardPage',
  'waiter-dashboard': 'WaiterDashboardPage',
};

const lazyPages = new Map<string, LazyExoticComponent<ComponentType<PageProps>>>();

export function lazyPage(shell: ShellKind, exportName: string): LazyExoticComponent<ComponentType<PageProps>> {
  const key = `${shell}:${exportName}`;
  let page = lazyPages.get(key);
  if (!page) {
    page = lazy(async () => {
      const component = (await portalLoaders[shell]())[exportName];
      if (!component) throw new Error(`Missing page export ${exportName}`);
      return { default: component };
    });
    lazyPages.set(key, page);
  }
  return page;
}

export const LazyStaffShell = lazy(() => import('../layouts/staff-shell').then((m) => ({ default: m.StaffShell })));
export const LazyGuestShell = lazy(() => import('../layouts/guest-shell').then((m) => ({ default: m.GuestShell })));
