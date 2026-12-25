import { useState } from 'react';
import { Icon } from '../../components/ui/icon';
import { cn } from '../../lib/cn';

/** Lazy-loaded dish image with a neutral placeholder (no image, disabled image management or a broken URL). */
export function DishThumbnail({ url, className }: { url: string | null | undefined; className?: string }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = typeof url === 'string' && url !== failedUrl;
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid shrink-0 place-items-center overflow-hidden rounded-xl bg-surface-sunken text-ink-muted',
        className ?? 'size-12',
      )}
    >
      {showImage ? (
        <img
          src={url}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className="size-full object-cover"
          onError={() => {
            setFailedUrl(url);
          }}
        />
      ) : (
        <Icon name="image" className="size-1/2 max-h-6 max-w-6 opacity-60" />
      )}
    </span>
  );
}
