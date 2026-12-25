/*
 * F20 theme initialisation (website-wide Light/Dark/System). Loaded as a same-origin classic script in <head>, before
 * the app and its styles, so the first paint already uses the right theme (no inline script, no CSP exception).
 * Stores only the preference word: 'light', 'dark' or 'system'. Keep the key and values in sync with src/lib/theme.ts.
 */
(function () {
  var preference = 'system';
  try {
    var stored = window.localStorage.getItem('restonex-theme');
    if (stored === 'light' || stored === 'dark' || stored === 'system') preference = stored;
  } catch (error) {
    // Storage unavailable (private mode, blocked): follow the system theme.
  }
  var dark =
    preference === 'dark' ||
    (preference === 'system' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches);
  var root = document.documentElement;
  root.setAttribute('data-theme', dark ? 'dark' : 'light');
  root.setAttribute('data-theme-preference', preference);
  root.style.colorScheme = dark ? 'dark' : 'light';
})();
