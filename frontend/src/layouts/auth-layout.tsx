import { Outlet } from 'react-router';
import { ThemeToggle } from '../components/ui/theme-toggle';
import { AuthShowcase } from '../features/auth/auth-showcase';
import { AUTH_SLIDES } from '../features/auth/auth-slides';
import { Brand, SkipLink } from './brand';

/**
 * Authentication frame (Maintenance Phase 4) for "/", /login and /setup-password. Desktop: photography on the left,
 * the form on the right. Tablet and mobile: a short photo banner above the form, which stays the primary focus.
 */
export function AuthLayout() {
  return (
    <div className="min-h-dvh bg-surface lg:grid lg:grid-cols-[minmax(0,1.08fr)_minmax(28rem,1fr)]">
      <SkipLink />

      <div className="p-2 sm:p-3 lg:sticky lg:top-0 lg:h-dvh">
        <AuthShowcase slides={AUTH_SLIDES} className="h-52 rounded-2xl sm:h-64 lg:h-full" />
      </div>

      <div className="flex min-h-[calc(100dvh-13rem)] flex-col lg:min-h-dvh">
        <header className="flex items-center justify-between gap-3 px-5 pt-4 sm:px-8 lg:pt-6">
          <span className="lg:invisible">
            <Brand to="/" />
          </span>
          <ThemeToggle />
        </header>

        <main
          id="main"
          tabIndex={-1}
          className="flex flex-1 items-center justify-center px-5 py-8 outline-none sm:px-8 lg:py-10"
        >
          <Outlet />
        </main>

        <footer className="px-5 pb-5 text-center text-xs text-ink-muted sm:px-8">
          © {new Date().getFullYear()} Restonex · Restaurant operations platform
        </footer>
      </div>
    </div>
  );
}
