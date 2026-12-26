import { useSyncExternalStore } from 'react';

/** Stores one word ("collapsed" or "expanded"); nothing personal or sensitive is persisted. */
const STORAGE_KEY = 'restonex-sidebar';
const listeners = new Set<() => void>();

function read(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === 'collapsed';
  } catch {
    return false;
  }
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) onChange();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener('storage', onStorage);
  };
}

export function setSidebarCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, collapsed ? 'collapsed' : 'expanded');
  } catch {
    // Storage unavailable (private mode): the choice simply lasts for this page view.
  }
  for (const listener of listeners) listener();
}

/** Desktop sidebar state, shared across tabs and remembered across visits. */
export function useSidebarCollapsed(): boolean {
  return useSyncExternalStore(subscribe, read, () => false);
}
