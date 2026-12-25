import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUTH_SLIDES } from '../features/auth/auth-slides';
import { mockApi, COOK, signedInAs, signedOut } from '../test/mock-api';
import { renderRoute } from '../test/render-route';

describe('MP4: authentication at the root', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('"/" opens Sign in by default, with Activate account as the only other tab', async () => {
    mockApi(signedOut);
    renderRoute('/');

    expect(await screen.findByRole('heading', { level: 1, name: 'Sign in' })).toBeInTheDocument();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Sign in', 'Activate account']);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(tabs[1]).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', tabs[0]?.id);
    expect(screen.getByLabelText('Email')).toBeInTheDocument();
  });

  it('Activate account explains the setup link and offers no registration or link-paste form', async () => {
    mockApi(signedOut);
    renderRoute('/');
    fireEvent.click(await screen.findByRole('tab', { name: 'Activate account' }));

    expect(screen.getByRole('heading', { level: 1, name: 'Activate account' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    expect(screen.getByText(/no public sign-up/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Back to sign in' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Sign in' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Sign in' })).toHaveFocus();
  });

  it('tabs follow the arrow-key pattern (roving tabindex)', async () => {
    mockApi(signedOut);
    renderRoute('/');
    const signIn = await screen.findByRole('tab', { name: 'Sign in' });
    expect(signIn).toHaveAttribute('tabindex', '0');

    fireEvent.keyDown(signIn, { key: 'ArrowRight' });
    const activate = screen.getByRole('tab', { name: 'Activate account' });
    expect(activate).toHaveFocus();
    expect(activate).toHaveAttribute('aria-selected', 'true');
    expect(signIn).toHaveAttribute('tabindex', '-1');

    fireEvent.keyDown(activate, { key: 'Home' });
    expect(screen.getByRole('tab', { name: 'Sign in' })).toHaveFocus();
  });

  it('a signed-in visitor at "/" goes straight to their workspace', async () => {
    mockApi(signedInAs(COOK));
    renderRoute('/');
    expect(await screen.findByRole('navigation', { name: 'Kitchen staff navigation' })).toBeInTheDocument();
  });

  it('the photo carousel advances automatically, and Pause stops it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    mockApi(signedOut);
    renderRoute('/');
    await screen.findByRole('heading', { level: 1, name: 'Sign in' });

    const first = AUTH_SLIDES[0]?.caption ?? '';
    const second = AUTH_SLIDES[1]?.caption ?? '';
    expect(screen.getByText(first)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(screen.getByText(second)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Pause slideshow' }));
    expect(screen.getByRole('button', { name: 'Play slideshow' })).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(18000);
    });
    expect(screen.getByText(second)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show slide 1 of 5' }));
    expect(screen.getByText(first)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show slide 1 of 5' })).toHaveAttribute('aria-current', 'true');
  });

  it('slides use same-origin AVIF/WebP photographs with meaningful alt text, loaded on demand; a failed photo falls back', async () => {
    mockApi(signedOut);
    const { container } = renderRoute('/');
    await screen.findByRole('heading', { level: 1, name: 'Sign in' });
    const carouselImages = () => [
      ...container.querySelectorAll<HTMLImageElement>('section[aria-roledescription="carousel"] img'),
    ];
    // MP6 (D2): only the first slide and, while the slideshow plays, the next one have an image element.
    const images = carouselImages();
    expect(images).toHaveLength(2);
    for (const source of container.querySelectorAll('section[aria-roledescription="carousel"] source')) {
      for (const candidate of (source.getAttribute('srcset') ?? '').split(',')) {
        expect(candidate.trim()).toMatch(/^\/[^/]/);
      }
    }
    expect(images.map((image) => image.alt)).toEqual(AUTH_SLIDES.slice(0, 2).map((slide) => slide.alt));
    expect(images[0]).toHaveAttribute('loading', 'eager');
    expect(images[1]).toHaveAttribute('loading', 'lazy');

    const first = images[0];
    if (!first) throw new Error('no slide image');
    fireEvent.error(first);
    expect(carouselImages().map((image) => image.alt)).toEqual([AUTH_SLIDES[1]?.alt]);
    expect(screen.getByText(AUTH_SLIDES[0]?.caption ?? '')).toBeInTheDocument();

    // Manual navigation requests that slide's photograph and, while playing, its successor (a preload that never
    // finished loading - jsdom fires no load event - is not kept); every alt is meaningful.
    fireEvent.click(screen.getByRole('button', { name: 'Show slide 4 of 5' }));
    expect(carouselImages().map((image) => image.alt)).toEqual(
      [AUTH_SLIDES[3], AUTH_SLIDES[4]].map((slide) => slide?.alt),
    );
    for (const slide of AUTH_SLIDES) expect(slide.alt.length).toBeGreaterThan(10);
  });

  it('prefers-reduced-motion: no autoplay until the visitor presses Play', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const original = Object.getOwnPropertyDescriptor(window, 'matchMedia');
    window.matchMedia = ((query: string) => ({
      matches: query.includes('reduce'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    try {
      mockApi(signedOut);
      const renderedAuth = renderRoute('/');
      const { container } = renderedAuth;
      await screen.findByRole('heading', { level: 1, name: 'Sign in' });
      act(() => {
        vi.advanceTimersByTime(18000);
      });
      expect(screen.getByText(AUTH_SLIDES[0]?.caption ?? '')).toBeInTheDocument();
      // MP6 (D2): without autoplay only the first photograph is requested.
      expect(container.querySelectorAll('section[aria-roledescription="carousel"] img')).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: 'Play slideshow' }));
      act(() => {
        vi.advanceTimersByTime(6000);
      });
      expect(screen.getByText(AUTH_SLIDES[1]?.caption ?? '')).toBeInTheDocument();
    } finally {
      if (original) Object.defineProperty(window, 'matchMedia', original);
      else Reflect.deleteProperty(window, 'matchMedia');
    }
  });

  it('/setup-password uses the same authentication frame', async () => {
    mockApi(signedOut);
    renderRoute('/setup-password');
    expect(await screen.findByRole('region', { name: 'Restonex highlights' })).toBeInTheDocument();
  });
});
