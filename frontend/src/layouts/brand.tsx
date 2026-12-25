import { useState } from "react";
import { Link } from "react-router";
import { useBranding } from "../features/images/use-images";
import { cn } from "../lib/cn";

/** The Restonex mark (fallback whenever no restaurant logo is published or it fails to load). */
export function BrandMark({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "grid size-9 shrink-0 place-items-center rounded-xl bg-brand-600 text-white shadow-sm",
        className,
      )}
    >
      <svg viewBox="0 0 24 24" className="size-5" fill="none" aria-hidden="true">
        <path
          d="M7 3v8a2 2 0 0 0 2 2v8M5 3v5m4-5v5M17 21V3c-2 1.5-3 4-3 7s1 4 3 4"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

/** Logo + product name, linking to the given home path. */
export function Brand({
  to = "/",
  subtitle = "Next-generation restaurant system",
  compact = false,
}: {
  to?: string;
  subtitle?: string;
  /** F20: logo only below sm (narrow staff headers that also hold the theme control). */
  compact?: boolean;
}) {
  // Maintenance Phase 3 (decision D1): the published restaurant logo, with the Restonex mark as fallback.
  const branding = useBranding();
  const logoUrl = branding.data?.logoUrl ?? null;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showLogo = logoUrl !== null && logoUrl !== failedUrl;
  return (
    <Link to={to} className="group flex min-w-0 items-center gap-3 rounded-lg">
      {showLogo ? (
        <span className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-xl bg-surface-raised ring-1 ring-line">
          <img
            src={logoUrl}
            alt=""
            className="size-full object-contain"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => {
              setFailedUrl(logoUrl);
            }}
          />
        </span>
      ) : (
        <BrandMark className="transition-transform duration-300 ease-out group-hover:-rotate-6 motion-reduce:transition-none motion-reduce:group-hover:rotate-0" />
      )}
      {/* Compact: the link keeps its accessible name while only the logo is shown. */}
      {compact ? <span className="sr-only sm:hidden">Restonex</span> : null}
      <span className={compact ? "hidden min-w-0 sm:block" : "min-w-0"}>
        <span className="block font-display text-base leading-tight font-semibold tracking-tight">
          Restonex
        </span>
        <span className="block truncate text-xs leading-tight text-ink-muted">
          {subtitle}
        </span>
      </span>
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
