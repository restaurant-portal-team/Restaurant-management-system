import { useSyncExternalStore } from 'react';

/**
 * F20 centralized theme (website-wide Light/Dark/System). The resolved theme is written to <html data-theme> and the
 * semantic tokens in styles/index.css follow it; Tailwind's dark: variant is bound to the same attribute. The first
 * paint is handled by public/theme-init.js (same key and values). Only the preference word is stored, never user data.
 */
export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'restonex-theme';
export const THEME_PREFERENCES: readonly ThemePreference[] = ['light', 'dark', 'system'];
const DARK_QUERY = '(prefers-color-scheme: dark)';

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system';
}

function darkQuery(): MediaQueryList | null {
  return typeof window.matchMedia === 'function' ? window.matchMedia(DARK_QUERY) : null;
}

/** Stored preference, or 'system' when nothing valid is stored or storage is unavailable. */
export function readStoredPreference(): ThemePreference {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(stored) ? stored : 'system';
  } catch {
    return 'system';
  }
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  if (preference !== 'system') return preference;
  return darkQuery()?.matches === true ? 'dark' : 'light';
}

export function applyTheme(preference: ThemePreference): ResolvedTheme {
  const resolved = resolveTheme(preference);
  const root = document.documentElement;
  root.dataset['theme'] = resolved;
  root.dataset['themePreference'] = preference;
  root.style.colorScheme = resolved;
  return resolved;
}

let current: ThemePreference = readStoredPreference();
const listeners = new Set<() => void>();
const emit = () => {
  for (const listener of listeners) listener();
};

const onSystemChange = () => {
  if (current === 'system') {
    applyTheme('system');
    emit();
  }
};
const onStorage = (event: StorageEvent) => {
  // Another tab changed the preference: follow it so every open tab shows the same theme.
  if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
  current = readStoredPreference();
  applyTheme(current);
  emit();
};

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    darkQuery()?.addEventListener('change', onSystemChange);
    window.addEventListener('storage', onStorage);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      darkQuery()?.removeEventListener('change', onSystemChange);
      window.removeEventListener('storage', onStorage);
    }
  };
}

export function getThemePreference(): ThemePreference {
  return current;
}

/** Applies at once and persists when storage is available (the choice still holds for this page otherwise). */
export function setThemePreference(preference: ThemePreference): void {
  current = preference;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Storage unavailable: keep the theme for this page view only.
  }
  applyTheme(preference);
  emit();
}

/** Re-reads storage and re-applies (app start and tests). */
export function initTheme(): ThemePreference {
  current = readStoredPreference();
  applyTheme(current);
  emit();
  return current;
}

export function useThemePreference(): ThemePreference {
  return useSyncExternalStore(subscribe, getThemePreference, getThemePreference);
}
