import { type ReactNode, useId, useState } from 'react';
import { Link } from 'react-router';
import { useBranding } from '../features/images/use-images';
import { cn } from '../lib/cn';

/** Cloche R geometry (Maintenance Phase 4, Concept A): an R whose bowl is a serving dome, resting on a plate line. */
const R_PATH = 'M16 33.5V20a8 8 0 0 1 16 0v1.5a6 6 0 0 1-6 6H16M25.5 27.5 32 34';

/**
 * The Restonex platform mark. Always the platform identity - never replaced by the Owner's restaurant logo
 * (that one is shown separately by RestaurantLogo).
 */
export function BrandMark({ className }: { className?: string }) {
  const gradient = useId();
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true" focusable="false" className={cn('size-8 shrink-0', className)}>
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" className="[stop-color:var(--color-brand-500)] dark:[stop-color:var(--color-brand-300)]" />
          <stop offset="1" className="[stop-color:var(--color-brand-700)] dark:[stop-color:var(--color-brand-400)]" />
        </linearGradient>
      </defs>
      <rect width="48" height="48" rx="13" fill={`url(#${gradient})`} />
      <g className="text-white dark:text-[#1a1816]">
        <circle cx="24" cy="9.4" r="1.9" fill="currentColor" />
        <path
          d={R_PATH}
          fill="none"
          stroke="currentColor"
          strokeWidth="3.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
      <path
        d="M11 37.5h26"
        strokeWidth="2.2"
        strokeLinecap="round"
        className="stroke-brand-100 dark:stroke-brand-800"
      />
    </svg>
  );
}

/** The Restonex wordmark (self-hosted Fraunces); "nex" carries the Ember accent. */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        'font-serif text-[1.0625rem] leading-none font-semibold tracking-[-0.02em] text-ink [font-optical-sizing:auto]',
        className,
      )}
    >
      Resto<span className="text-brand-600 dark:text-brand-400">nex</span>
    </span>
  );
}

/** Platform brand: mark + wordmark (+ optional subtitle), linking to the given home path. */
export function Brand({
  to = '/',
  subtitle,
  compact = false,
  collapsed = false,
}: {
  to?: string;
  subtitle?: string;
  /** F20: mark only below sm (narrow staff headers that also hold the theme control). */
  compact?: boolean;
  /** Collapsed desktop sidebar: mark only at every size. */
  collapsed?: boolean;
}) {
  return (
    <Link
      to={to}
      aria-label={collapsed ? 'Restonex home' : undefined}
      className="group flex min-w-0 items-center gap-2.5 rounded-lg"
    >
      <BrandMark className="transition-transform duration-300 ease-out group-hover:-rotate-3 motion-reduce:transition-none motion-reduce:group-hover:rotate-0" />
      {/* Compact: the link keeps its accessible name while only the mark is shown. */}
      {compact ? <span className="sr-only sm:hidden">Restonex</span> : null}
      {collapsed ? null : (
        <span className={compact ? 'hidden min-w-0 sm:block' : 'min-w-0'}>
          <Wordmark className="block" />
          {subtitle ? (
            <span className="mt-1 block truncate text-[0.6875rem] leading-tight text-ink-muted">{subtitle}</span>
          ) : null}
        </span>
      )}
    </Link>
  );
}

/**
 * The Owner-uploaded restaurant logo (Maintenance Phase 3, decision D1), kept separate from the platform brand.
 * Renders nothing when no logo is published or the image fails to load (unless a fallback is given).
 */
export function RestaurantLogo({
  className,
  fallback = null,
  to,
}: {
  className?: string;
  fallback?: ReactNode;
  /** When given, the logo links there (its alt text names the link). */
  to?: string;
}) {
  const branding = useBranding();
  const logoUrl = branding.data?.logoUrl ?? null;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (logoUrl === null || logoUrl === failedUrl) return <>{fallback}</>;
  const logo = (
    <span
      className={cn(
        'grid size-8 shrink-0 place-items-center overflow-hidden rounded-lg bg-surface-raised ring-1 ring-line',
        className,
      )}
    >
      <img
        src={logoUrl}
        alt="Restaurant logo"
        className="size-full object-contain"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => {
          setFailedUrl(logoUrl);
        }}
      />
    </span>
  );
  return to === undefined ? (
    logo
  ) : (
    <Link to={to} className="rounded-lg">
      {logo}
    </Link>
  );
}

export function SkipLink() {
  return (
    <a
      href="#main"
      className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-surface-raised focus:px-4 focus:py-2 focus:shadow-(--shadow-card)"
    >
      Skip to content
    </a>
  );
}
