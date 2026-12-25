/// <reference types="node" />
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeToggle } from '../components/ui/theme-toggle';
import { COOK, mockApi, OWNER, signedInAs, signedOut } from '../test/mock-api';
import { renderRoute } from '../test/render-route';
import { getThemePreference, initTheme, setThemePreference, THEME_STORAGE_KEY } from './theme';

const WAITER = { id: 'u-waiter', fullName: 'Sana Iqbal', email: 'waiter@example.com', role: 'WAITER' } as const;
const root = document.documentElement;

/** A controllable prefers-color-scheme query. */
function stubSystem(dark: boolean) {
  const listeners = new Set<() => void>();
  const query = {
    matches: dark,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  };
  vi.stubGlobal('matchMedia', vi.fn(() => query));
  return {
    set(next: boolean) {
      query.matches = next;
      act(() => {
        for (const listener of listeners) listener();
      });
    },
  };
}

beforeEach(() => {
  window.localStorage.clear();
  delete root.dataset['theme'];
  delete root.dataset['themePreference'];
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('theme store (F20)', () => {
  it.each([
    [true, 'dark'],
    [false, 'light'],
  ] as const)('follows the system (dark=%s) when nothing is stored', (dark, expected) => {
    stubSystem(dark);
    expect(initTheme()).toBe('system');
    expect(root.dataset['theme']).toBe(expected);
    expect(root.style.colorScheme).toBe(expected);
  });

  it('an explicit stored choice wins over the system; invalid stored values fall back to system', () => {
    stubSystem(false);
    window.localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    initTheme();
    expect(root.dataset['theme']).toBe('dark');
    window.localStorage.setItem(THEME_STORAGE_KEY, '<script>alert(1)</script>');
    expect(initTheme()).toBe('system');
    expect(root.dataset['theme']).toBe('light');
  });

  it('persists only the preference word and applies it at once', () => {
    stubSystem(false);
    initTheme();
    setThemePreference('dark');
    expect(root.dataset['theme']).toBe('dark');
    expect(root.dataset['themePreference']).toBe('dark');
    expect(window.localStorage).toHaveLength(1);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('keeps working when storage is unavailable', () => {
    stubSystem(true);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(initTheme()).toBe('system');
    expect(root.dataset['theme']).toBe('dark');
    setThemePreference('light');
    expect(root.dataset['theme']).toBe('light');
    expect(getThemePreference()).toBe('light');
  });

  it('follows system changes only while System is selected, and other tabs through the storage event', () => {
    const system = stubSystem(false);
    initTheme();
    render(<ThemeToggle />);
    system.set(true);
    expect(root.dataset['theme']).toBe('dark');
    act(() => {
      setThemePreference('light');
    });
    system.set(true);
    expect(root.dataset['theme']).toBe('light');

    window.localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'dark' }));
    });
    expect(root.dataset['theme']).toBe('dark');
    expect(screen.getByRole('radio', { name: 'Dark theme' })).toBeChecked();
  });
});

describe('theme-init.js (first paint, no inline script)', () => {
  const source = readFileSync(resolve(process.cwd(), 'public/theme-init.js'), 'utf8');
  // Runs the project's own static file under test.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const script = new Function(source) as () => void;
  const run = () => {
    script();
  };

  it('uses the same key and values as the app store', () => {
    stubSystem(false);
    window.localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    run();
    expect([root.dataset['theme'], root.dataset['themePreference']]).toEqual(['dark', 'dark']);
    window.localStorage.setItem(THEME_STORAGE_KEY, 'bogus');
    run();
    expect([root.dataset['theme'], root.dataset['themePreference']]).toEqual(['light', 'system']);
  });

  it('follows the system when storage throws', () => {
    stubSystem(true);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    run();
    expect(root.dataset['theme']).toBe('dark');
  });

  it('is loaded from index.html as a same-origin script before the app', () => {
    const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
    const init = html.indexOf('<script src="/theme-init.js"></script>');
    expect(init).toBeGreaterThan(-1);
    expect(init).toBeLessThan(html.indexOf('/src/main.tsx'));
    expect(html).not.toMatch(/<script>(?!<)/);
  });
});

describe('ThemeToggle (F20)', () => {
  it('is an accessible radio group that switches and persists the theme', () => {
    stubSystem(false);
    initTheme();
    render(<ThemeToggle />);
    const group = screen.getByRole('group', { name: 'Colour theme' });
    const radios = within(group).getAllByRole('radio');
    expect(radios.map((r) => r.getAttribute('value'))).toEqual(['light', 'dark', 'system']);
    expect(within(group).getByRole('radio', { name: 'System theme' })).toBeChecked();
    fireEvent.click(within(group).getByRole('radio', { name: 'Dark theme' }));
    expect(root.dataset['theme']).toBe('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(within(group).getByRole('radio', { name: 'Dark theme' })).toBeChecked();
    fireEvent.click(within(group).getByRole('radio', { name: 'Light theme' }));
    expect(root.dataset['theme']).toBe('light');
  });

  it.each([
    ['the public home page', '/', signedOut],
    ['sign in', '/login', signedOut],
    ['account activation', '/setup-password', signedOut],
    ['the customer menu', '/menu', signedOut],
    ['the owner portal', '/owner', signedInAs(OWNER)],
    ['the kitchen portal', '/kitchen', signedInAs(COOK)],
    ['the waiter portal', '/waiter', signedInAs(WAITER)],
  ])('is available on %s and keeps the choice across navigation', async (_name, path, api) => {
    stubSystem(false);
    window.localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    initTheme();
    mockApi(api);
    renderRoute(path);
    const group = await screen.findByRole('group', { name: 'Colour theme' });
    expect(within(group).getByRole('radio', { name: 'Dark theme' })).toBeChecked();
    expect(root.dataset['theme']).toBe('dark');
  });
});
