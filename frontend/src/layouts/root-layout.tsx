import { Outlet } from 'react-router';
import { ThemeToggle } from '../components/ui/theme-toggle';
import { AccountMenu } from './account-menu';
import { Brand, SkipLink } from './brand';

/** Public layout for the 404 page. Authentication uses AuthLayout; workspaces use StaffShell / GuestShell. */
export function RootLayout() {
  return (
    <div className="flex min-h-dvh flex-col">
      <SkipLink />

      <header className="sticky top-0 z-40 border-b border-line bg-surface/80 backdrop-blur-md">
        <div className="mx-auto flex h-[3.25rem] max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
          <Brand />
          <div className="flex shrink-0 items-center gap-2 sm:gap-3">
            <ThemeToggle />
            <AccountMenu />
          </div>
        </div>
      </header>

      <main id="main" tabIndex={-1} className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 outline-none sm:px-6 sm:py-12">
        <Outlet />
      </main>

      <footer className="border-t border-line">
        <div className="mx-auto max-w-6xl px-4 py-5 text-xs text-ink-muted sm:px-6">
          © {new Date().getFullYear()} Restonex · Restaurant operations platform
        </div>
      </footer>
    </div>
  );
}
