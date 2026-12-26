import { useId, useState } from 'react';
import { Outlet, useLocation } from 'react-router';
import { NAVIGATION, shellBasePath } from '../app/navigation';
import { Dialog } from '../components/ui/dialog';
import { Icon } from '../components/ui/icon';
import { ThemeToggle } from '../components/ui/theme-toggle';
import { roleLabel, type StaffRole } from '../features/auth/auth-api';
import { NotificationBell } from '../features/stock-alerts/notification-bell';
import { cn } from '../lib/cn';
import { setSidebarCollapsed, useSidebarCollapsed } from '../lib/sidebar-preference';
import { AccountMenu } from './account-menu';
import { Brand, RestaurantLogo, SkipLink } from './brand';
import { SidebarNav } from './sidebar-nav';

/**
 * Authenticated workspace frame for OWNER, KITCHEN_STAFF and WAITER (always rendered inside RequireAuth).
 * Desktop (lg+): a compact sidebar (220 px) that collapses to a 64 px icon rail with tooltips; the choice is
 * remembered. Smaller screens: a menu button opens the same navigation in a modal drawer (native <dialog>:
 * focus trap, Escape, focus returns to the button).
 */
export function StaffShell({ role }: { role: StaffRole }) {
  const { pathname } = useLocation();
  // The drawer remembers the path it was opened on, so any route change (link, back/forward) closes it.
  const [menuOpenedAt, setMenuOpenedAt] = useState<string | null>(null);
  const menuOpen = menuOpenedAt === pathname;
  const collapsed = useSidebarCollapsed();
  const railId = useId();
  const groups = NAVIGATION[role];
  const label = roleLabel(role);
  const navLabel = `${label} navigation`;

  return (
    <div
      className={cn(
        'min-h-dvh lg:grid lg:transition-[grid-template-columns] lg:duration-200 lg:ease-out motion-reduce:transition-none',
        collapsed ? 'lg:grid-cols-[4rem_minmax(0,1fr)]' : 'lg:grid-cols-[13.75rem_minmax(0,1fr)]',
      )}
    >
      <SkipLink />

      <aside
        id={railId}
        className="sticky top-0 z-20 hidden h-dvh flex-col border-r border-line bg-surface-raised lg:flex"
      >
        <div className={cn('flex h-[3.25rem] shrink-0 items-center', collapsed ? 'justify-center' : 'px-4')}>
          <Brand to={shellBasePath(role)} collapsed={collapsed} />
        </div>

        <div className={cn('min-h-0 flex-1 overflow-y-auto py-3', collapsed ? 'px-2' : 'px-3')}>
          <SidebarNav groups={groups} label={navLabel} collapsed={collapsed} />
        </div>

        <div className={cn('shrink-0 border-t border-line p-2', collapsed && 'flex justify-center')}>
          <button
            type="button"
            onClick={() => {
              setSidebarCollapsed(!collapsed);
            }}
            aria-expanded={!collapsed}
            aria-controls={railId}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className={cn(
              'flex h-9 items-center gap-2.5 rounded-lg text-[0.8125rem] font-medium text-ink-muted transition-colors',
              'hover:bg-surface-sunken hover:text-ink',
              collapsed ? 'w-10 justify-center' : 'w-full px-2.5',
            )}
          >
            <Icon
              name={collapsed ? 'chevronRight' : 'chevronLeft'}
              className="size-[1.125rem] transition-transform duration-200"
            />
            {collapsed ? null : <span aria-hidden="true">Collapse</span>}
          </button>
        </div>
      </aside>

      <div className="flex min-h-dvh min-w-0 flex-col">
        <header className="sticky top-0 z-30 border-b border-line bg-surface/85 backdrop-blur-md">
          <div className="flex h-[3.25rem] items-center justify-between gap-3 px-3 sm:px-5 lg:px-6">
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setMenuOpenedAt(pathname);
                }}
                aria-label="Open navigation menu"
                aria-expanded={menuOpen}
                aria-haspopup="dialog"
                className="grid size-9 place-items-center rounded-lg text-ink transition-colors hover:bg-surface-sunken lg:hidden"
              >
                <Icon name="menu" className="size-5" />
              </button>
              <span className="min-w-0 lg:hidden">
                <Brand to={shellBasePath(role)} compact />
              </span>
              {/* The Owner's restaurant logo (if published) identifies the venue; the platform brand stays in the rail. */}
              <span className="hidden lg:flex">
                <RestaurantLogo className="size-7" />
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2.5">
              <ThemeToggle />
              {role === 'OWNER' ? <NotificationBell /> : null}
              <AccountMenu />
            </div>
          </div>
        </header>

        <main
          id="main"
          tabIndex={-1}
          className="mx-auto w-full max-w-[90rem] flex-1 px-4 py-5 outline-none sm:px-6 sm:py-6 lg:px-7"
        >
          <Outlet />
        </main>
      </div>

      <Dialog
        open={menuOpen}
        onClose={() => {
          setMenuOpenedAt(null);
        }}
        title={`${label} menu`}
        placement="left"
      >
        <SidebarNav
          groups={groups}
          label={`${navLabel} (mobile)`}
          onNavigate={() => {
            setMenuOpenedAt(null);
          }}
        />
      </Dialog>
    </div>
  );
}
