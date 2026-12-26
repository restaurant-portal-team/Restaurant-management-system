import { Suspense } from 'react';
import type { RouteObject } from 'react-router';
import { RequireAuth } from '../components/require-auth';
import { LoadingState } from '../components/ui/states';
import type { StaffRole } from '../features/auth/auth-api';
import { AuthLayout } from '../layouts/auth-layout';
import { RootLayout } from '../layouts/root-layout';
import { LoginPage } from '../routes/login-page';
import { NotFoundPage } from '../routes/not-found-page';
import { RouteErrorPage } from '../routes/route-error-page';
import { SetupPasswordPage } from '../routes/setup-password-page';
import { LazyGuestShell, LazyStaffShell, lazyPage, PAGE_EXPORTS } from './lazy-portals';
import { type NavItem, navItems, type ShellKind } from './navigation';

function pageFor(item: NavItem, shell: ShellKind) {
  const exportName =
    item.page.kind === 'profile' ? 'ProfilePage' : (PAGE_EXPORTS[item.page.id] ?? 'StaffPage');
  const Page = lazyPage(shell, exportName);
  return (
    <Suspense fallback={<LoadingState label="Loading page" />}>
      <Page {...(item.page.kind === 'profile' ? { title: item.label } : {})} />
    </Suspense>
  );
}

// Maintenance Phase 6 (D1): portal chunks load through ./lazy-portals after RequireAuth admits the session.
const shellFallback = <LoadingState label="Loading workspace" className="min-h-screen" />;

/** Child routes generated from the navigation config, so every link has exactly one page. */
function shellRoutes(shell: ShellKind): RouteObject[] {
  return navItems(shell).map((item) => ({ path: item.to, element: pageFor(item, shell) }));
}

function staffWorkspace(role: StaffRole): RouteObject {
  return {
    element: <RequireAuth roles={[role]} />,
    errorElement: <RouteErrorPage />,
    children: [
      {
        element: (
          <Suspense fallback={shellFallback}>
            <LazyStaffShell role={role} />
          </Suspense>
        ),
        children: shellRoutes(role),
      },
    ],
  };
}

export const routes: RouteObject[] = [
  {
    // Maintenance Phase 4: the root opens the authentication experience (Sign in by default); sessions are
    // redirected to their role workspace by LoginPage. The former introductory landing page was removed.
    element: <AuthLayout />,
    errorElement: <RouteErrorPage />,
    children: [
      { index: true, element: <LoginPage /> },
      { path: 'login', element: <LoginPage /> },
      { path: 'setup-password', element: <SetupPasswordPage /> },
    ],
  },
  {
    element: <RootLayout />,
    errorElement: <RouteErrorPage />,
    children: [{ path: '*', element: <NotFoundPage /> }],
  },
  staffWorkspace('OWNER'),
  staffWorkspace('KITCHEN_STAFF'),
  staffWorkspace('WAITER'),
  {
    element: (
      <Suspense fallback={shellFallback}>
        <LazyGuestShell />
      </Suspense>
    ),
    errorElement: <RouteErrorPage />,
    children: shellRoutes('CUSTOMER'),
  },
];
