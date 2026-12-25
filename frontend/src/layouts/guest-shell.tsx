import { NavLink, Outlet } from 'react-router';
import { navItems } from '../app/navigation';
import { Icon } from '../components/ui/icon';
import { ThemeToggle } from '../components/ui/theme-toggle';
import { cn } from '../lib/cn';
import { Brand, RestaurantLogo, SkipLink } from './brand';

/**
 * Public customer shell (decision A2: customers are unauthenticated guests). Contains no staff links,
 * no account menu and no staff data. Table identification is decided before F11 (decision U1).
 */
export function GuestShell() {
  const items = navItems('CUSTOMER');

  return (
    <div className="flex min-h-dvh flex-col">
      <SkipLink />
      <header className="sticky top-0 z-30 border-b border-line bg-surface/80 backdrop-blur-md">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-2.5 sm:px-6">
          {/* The restaurant's own logo leads for guests; the Restonex brand is the fallback (Maintenance Phase 3 D1). */}
          <RestaurantLogo
            to="/menu"
            className="size-9"
            fallback={<Brand to="/menu" subtitle="Order from your table" />}
          />
          {/* Mobile: theme control beside the brand, navigation on its own row; sm+: brand, navigation, theme. */}
          <ThemeToggle className="sm:order-last" />
          <nav aria-label="Customer navigation" className="-mx-1 w-full overflow-x-auto sm:w-auto">
            <ul className="flex gap-1">
              {items.map((item) => (
                <li key={item.to}>
                  <NavLink
                    to={item.to}
                    className={({ isActive }) =>
                      cn(
                        'flex min-h-10 items-center gap-2 rounded-lg px-3 text-sm font-medium whitespace-nowrap transition-colors',
                        isActive
                          ? 'bg-brand-50 text-brand-800 dark:bg-brand-900/40 dark:text-brand-100'
                          : 'text-ink-muted hover:bg-surface-sunken hover:text-ink',
                      )
                    }
                  >
                    <Icon name={item.icon} />
                    {item.label}
                  </NavLink>
                </li>
              ))}
            </ul>
          </nav>
        </div>
      </header>

      <main id="main" tabIndex={-1} className="mx-auto w-full max-w-5xl flex-1 px-4 py-6 outline-none sm:px-6 sm:py-8">
        <Outlet />
      </main>

      <footer className="border-t border-line">
        <div className="mx-auto max-w-5xl px-4 py-5 text-xs text-ink-muted sm:px-6">
          Prices and availability are confirmed by the restaurant when you order.
        </div>
      </footer>
    </div>
  );
}
