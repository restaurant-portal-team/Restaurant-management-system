import { useEffect, useId, useState } from 'react';
import { Icon } from '../../components/ui/icon';
import { BrandMark, Wordmark } from '../../layouts/brand';
import { cn } from '../../lib/cn';
import { useReducedMotion } from '../../lib/use-reduced-motion';
import type { AuthSlide } from './auth-slides';

const INTERVAL_MS = 6000;

interface AuthShowcaseProps {
  slides: readonly AuthSlide[];
  className?: string;
}

/**
 * Automatic photo carousel for the authentication page (WAI-ARIA carousel pattern): crossfade every 6 s, paused
 * on hover, keyboard focus, an explicit Pause control and prefers-reduced-motion. Photos are same-origin; a slide
 * whose image fails falls back to its gradient. Purely decorative for the sign-in task, so it never takes focus first.
 *
 * Maintenance Phase 6 (D2): images load on demand. Only slides already shown get their image, plus the next slide
 * while the slideshow plays (so the crossfade never reveals an empty frame). Under reduced motion (no autoplay) only
 * the first image loads until the visitor navigates manually.
 */
export function AuthShowcase({ slides, className }: AuthShowcaseProps) {
  const reducedMotion = useReducedMotion();
  const [index, setIndex] = useState(0);
  /** auto: play unless reduced motion is requested; paused / playing: the visitor's explicit choice. */
  const [mode, setMode] = useState<'auto' | 'paused' | 'playing'>('auto');
  const [hovering, setHovering] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  /** Slide positions whose image may render (shown at least once, or fully loaded as a preload). */
  const [requested, setRequested] = useState<ReadonlySet<number>>(() => new Set([0]));
  const liveId = useId();

  const count = slides.length;
  const wantsPlay = mode === 'playing' || (mode === 'auto' && !reducedMotion);
  const playing = count > 1 && wantsPlay && !hovering && !focusWithin;

  const show = (position: number) => {
    setIndex(position);
    setRequested((previous) => (previous.has(position) ? previous : new Set(previous).add(position)));
  };
  const keep = (position: number) => {
    setRequested((previous) => (previous.has(position) ? previous : new Set(previous).add(position)));
  };

  useEffect(() => {
    if (!playing) return undefined;
    const next = (index + 1) % count;
    // Re-armed for every shown slide; a hidden tab skips the tick instead of advancing.
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      setIndex(next);
      setRequested((previous) => (previous.has(next) ? previous : new Set(previous).add(next)));
    }, INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [playing, count, index]);

  const preload = playing ? (index + 1) % count : -1;
  const current = slides[index] ?? slides[0];
  if (!current) return null;

  return (
    <section
      aria-roledescription="carousel"
      aria-label="Restonex highlights"
      className={cn('relative isolate overflow-hidden bg-[#120c09] text-white', className)}
      onMouseEnter={() => {
        setHovering(true);
      }}
      onMouseLeave={() => {
        setHovering(false);
      }}
      onFocus={() => {
        setFocusWithin(true);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusWithin(false);
      }}
    >
      {slides.map((slide, position) => {
        const active = position === index;
        const showImage =
          slide.image !== undefined && !failed.has(slide.id) && (requested.has(position) || position === preload);
        return (
          <div
            key={slide.id}
            role="group"
            aria-roledescription="slide"
            aria-label={`${String(position + 1)} of ${String(count)}`}
            aria-hidden={!active}
            className={cn(
              'absolute inset-0 transition-opacity duration-700 ease-out motion-reduce:transition-none',
              active ? 'opacity-100' : 'opacity-0',
            )}
            style={{ backgroundImage: slide.gradient }}
          >
            {showImage && slide.image ? (
              <picture>
                <source
                  type="image/avif"
                  srcSet={`${slide.image.avifSmall} 800w, ${slide.image.avif} 1600w`}
                  sizes="(min-width: 1024px) 55vw, 100vw"
                />
                <source
                  type="image/webp"
                  srcSet={`${slide.image.webpSmall} 800w, ${slide.image.webp} 1600w`}
                  sizes="(min-width: 1024px) 55vw, 100vw"
                />
                <img
                  src={slide.image.webp}
                  alt={slide.alt}
                  loading={position === 0 ? 'eager' : 'lazy'}
                  fetchPriority={position === 0 ? 'high' : 'low'}
                  onLoad={() => {
                    keep(position);
                  }}
                  decoding="async"
                  width={1600}
                  height={2000}
                  style={{ objectPosition: slide.focus }}
                  className={cn(
                    'size-full object-cover',
                    active && 'scale-[1.04] transition-transform duration-[7000ms] ease-out motion-reduce:scale-100',
                  )}
                  onError={() => {
                    setFailed((previous) => new Set(previous).add(slide.id));
                  }}
                />
              </picture>
            ) : null}
          </div>
        );
      })}

      {/* Legibility scrims: the text always sits on a dark, even background whatever the photograph. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[linear-gradient(180deg,rgb(13_9_7/38%)_0%,rgb(13_9_7/62%)_40%,rgb(13_9_7/86%)_100%)] lg:bg-[radial-gradient(70%_35%_at_0%_0%,rgb(13_9_7/50%),transparent_70%),linear-gradient(180deg,rgb(13_9_7/72%)_0%,transparent_30%,transparent_45%,rgb(13_9_7/88%)_100%)]"
      />

      <div className="relative flex h-full flex-col justify-end p-5 sm:p-7 lg:justify-between lg:p-9">
        {/* Desktop only: on smaller screens the form header already shows the brand. */}
        <div className="hidden items-center gap-2.5 lg:flex">
          <BrandMark className="size-8" />
          <Wordmark className="text-lg text-white [&>span]:text-brand-100" />
        </div>

        <div className="max-w-md">
          <div id={liveId} aria-live={playing ? 'off' : 'polite'} aria-atomic="true">
            <p className="font-serif text-xl leading-snug font-medium tracking-[-0.01em] text-balance sm:text-2xl lg:text-[1.75rem]">
              {current.caption}
            </p>
            <p className="mt-2 hidden text-sm text-white/75 sm:block">{current.detail}</p>
          </div>

          <div className="mt-5 flex items-center gap-3">
            <div className="flex items-center gap-1.5">
              {slides.map((slide, position) => (
                <button
                  key={slide.id}
                  type="button"
                  aria-label={`Show slide ${String(position + 1)} of ${String(count)}`}
                  aria-current={position === index ? 'true' : undefined}
                  aria-controls={liveId}
                  onClick={() => {
                    show(position);
                  }}
                  className="group grid h-6 place-items-center px-0.5"
                >
                  <span
                    className={cn(
                      'block h-1 rounded-full transition-all duration-300 motion-reduce:transition-none',
                      position === index ? 'w-7 bg-white' : 'w-4 bg-white/35 group-hover:bg-white/60',
                    )}
                  />
                </button>
              ))}
            </div>
            {count > 1 ? (
              <button
                type="button"
                onClick={() => {
                  setMode(wantsPlay ? 'paused' : 'playing');
                }}
                aria-label={wantsPlay ? 'Pause slideshow' : 'Play slideshow'}
                className="ml-auto grid size-8 place-items-center rounded-full border border-white/30 bg-black/25 text-white backdrop-blur-sm transition-colors hover:bg-black/45"
              >
                <Icon name={wantsPlay ? 'pause' : 'play'} className="size-3.5" />
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}
