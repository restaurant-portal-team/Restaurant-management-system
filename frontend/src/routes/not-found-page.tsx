import { Link } from 'react-router';

export function NotFoundPage() {
  return (
    <section className="mx-auto max-w-md animate-fade-up py-16 text-center">
      <p className="font-serif text-5xl font-semibold text-brand-600 dark:text-brand-400">404</p>
      <h1 className="mt-3 text-xl font-semibold tracking-tight">Page not found</h1>
      <p className="mt-1.5 text-sm text-ink-muted">The page you are looking for does not exist.</p>
      <Link
        to="/"
        className="mt-6 inline-flex h-9 items-center rounded-lg bg-brand-600 px-3.5 text-sm font-medium text-white shadow-sm transition-colors hover:bg-brand-700"
      >
        Back to home
      </Link>
    </section>
  );
}
