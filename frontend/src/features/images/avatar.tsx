import { useState } from 'react';
import { cn } from '../../lib/cn';
import { avatarColor, initialsOf } from './initials';

const SIZES = {
  sm: 'size-8 text-xs',
  md: 'size-10 text-sm',
  lg: 'size-24 text-2xl sm:size-28 sm:text-3xl',
} as const;

/**
 * Circular profile picture with an initials fallback (no picture, image management disabled, broken or expired URL).
 * Decorative by default: the person's name is always shown as text next to it.
 */
export function Avatar({
  name,
  seed,
  url,
  size = 'md',
  className,
  label,
}: {
  name: string;
  /** Stable colour seed, normally the user id. */
  seed: string;
  url: string | null | undefined;
  size?: keyof typeof SIZES;
  className?: string;
  /** Accessible name when the avatar is NOT accompanied by visible text. */
  label?: string;
}) {
  // Remember which URL failed, so a new (refreshed) URL is tried again automatically.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = typeof url === 'string' && url !== failedUrl;
  const a11y = label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true };

  return (
    <span
      {...a11y}
      className={cn(
        'relative inline-grid shrink-0 place-items-center overflow-hidden rounded-full font-semibold text-white select-none',
        'ring-2 ring-surface-raised',
        SIZES[size],
        showImage ? 'bg-surface-sunken' : avatarColor(seed),
        className,
      )}
    >
      {showImage ? (
        <img
          src={url}
          alt=""
          className="size-full object-cover"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => {
            setFailedUrl(url);
          }}
        />
      ) : (
        <span>{initialsOf(name)}</span>
      )}
    </span>
  );
}
