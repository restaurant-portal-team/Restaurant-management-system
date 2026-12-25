import type { RouteObject } from 'react-router';
import { RequireAuth } from '../components/require-auth';
import type { StaffRole } from '../features/auth/auth-api';
import { AuthLayout } from '../layouts/auth-layout';
import { GuestShell } from '../layouts/guest-shell';
import { RootLayout } from '../layouts/root-layout';
import { StaffShell } from '../layouts/staff-shell';
import { BillingPage } from '../routes/billing-page';
import { CartPage } from '../routes/cart-page';
import { CustomerMenuPage } from '../routes/customer-menu-page';
import { IngredientsPage } from '../routes/ingredients-page';
import { KitchenDashboardPage } from '../routes/kitchen-dashboard-page';
import { WaiterDashboardPage } from '../routes/waiter-dashboard-page';
import { KitchenHistoryPage } from '../routes/kitchen-history-page';
import { KitchenNewOrdersPage } from '../routes/kitchen-new-orders-page';
import { KitchenPreparingPage } from '../routes/kitchen-preparing-page';
import { KitchenReadyPage } from '../routes/kitchen-ready-page';
import { LoginPage } from '../routes/login-page';
import { LowStockPage } from '../routes/low-stock-page';
import { MyOrdersPage } from '../routes/my-orders-page';
import { NotFoundPage } from '../routes/not-found-page';
import { OwnerDashboardPage } from '../routes/owner-dashboard-page';
import { OwnerOrdersPage } from '../routes/owner-orders-page';
import { SetupPasswordPage } from '../routes/setup-password-page';
import { MenuPage } from '../routes/menu-page';
import { StaffPage } from '../routes/staff-page';
import { StockAdjustmentsPage } from '../routes/stock-adjustments-page';
import { StockHistoryPage } from '../routes/stock-history-page';
import { TablesPage } from '../routes/tables-page';
import { WaiterActivePage } from '../routes/waiter-active-page';
import { WaiterReadyPage } from '../routes/waiter-ready-page';
import { WaiterServedPage } from '../routes/waiter-served-page';
import { ComingSoonPage, OverviewPage, ProfilePage } from '../routes/workspace-pages';
import { type NavItem, navItems, type ShellKind } from './navigation';

function pageFor(shell: ShellKind, item: NavItem) {
  switch (item.page.kind) {
    case 'overview':
      return shell === 'CUSTOMER' ? (
        <ComingSoonPage title={item.label} feature={item.page.feature} />
      ) : (
        <OverviewPage role={shell} feature={item.page.feature} />
      );
    case 'planned':
      return <ComingSoonPage title={item.label} feature={item.page.feature} />;
    case 'profile':
      return <ProfilePage title={item.label} />;
    case 'section':
      if (item.page.id === 'tables') return <TablesPage />;
      if (item.page.id === 'ingredients') return <IngredientsPage />;
      if (item.page.id === 'adjustments') return <StockAdjustmentsPage />;
      if (item.page.id === 'history') return <StockHistoryPage />;
      if (item.page.id === 'menu') return <MenuPage />;
      if (item.page.id === 'customer-menu') return <CustomerMenuPage />;
      if (item.page.id === 'cart') return <CartPage />;
      if (item.page.id === 'kitchen-new') return <KitchenNewOrdersPage />;
      if (item.page.id === 'kitchen-preparing') return <KitchenPreparingPage />;
      if (item.page.id === 'kitchen-ready') return <KitchenReadyPage />;
      if (item.page.id === 'waiter-ready') return <WaiterReadyPage />;
      if (item.page.id === 'owner-orders') return <OwnerOrdersPage />;
      if (item.page.id === 'kitchen-history') return <KitchenHistoryPage />;
      if (item.page.id === 'waiter-active') return <WaiterActivePage />;
      if (item.page.id === 'waiter-served') return <WaiterServedPage />;
      if (item.page.id === 'my-orders') return <MyOrdersPage />;
      if (item.page.id === 'billing') return <BillingPage />;
      if (item.page.id === 'low-stock') return <LowStockPage />;
      if (item.page.id === 'owner-dashboard') return <OwnerDashboardPage />;
      if (item.page.id === 'kitchen-dashboard') return <KitchenDashboardPage />;
      if (item.page.id === 'waiter-dashboard') return <WaiterDashboardPage />;
      return <StaffPage />;
  }
}

/** Child routes generated from the navigation config, so every link has exactly one page. */
function shellRoutes(shell: ShellKind): RouteObject[] {
  return navItems(shell).map((item) => ({ path: item.to, element: pageFor(shell, item) }));
}

function staffWorkspace(role: StaffRole): RouteObject {
  return {
    element: <RequireAuth roles={[role]} />,
    children: [{ element: <StaffShell role={role} />, children: shellRoutes(role) }],
  };
}

export const routes: RouteObject[] = [
  {
    // Maintenance Phase 4: the root opens the authentication experience (Sign in by default); sessions are
    // redirected to their role workspace by LoginPage. The former introductory landing page was removed.
    element: <AuthLayout />,
    children: [
      { index: true, element: <LoginPage /> },
      { path: 'login', element: <LoginPage /> },
      { path: 'setup-password', element: <SetupPasswordPage /> },
    ],
  },
  {
    element: <RootLayout />,
    children: [{ path: '*', element: <NotFoundPage /> }],
  },
  staffWorkspace('OWNER'),
  staffWorkspace('KITCHEN_STAFF'),
  staffWorkspace('WAITER'),
  { element: <GuestShell />, children: shellRoutes('CUSTOMER') },
];
