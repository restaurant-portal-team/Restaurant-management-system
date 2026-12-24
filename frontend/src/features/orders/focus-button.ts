/**
 * Moves keyboard focus to the button with this accessible label (aria-label) after a re-render swapped the control
 * the user was on (Add <-> stepper, removed cart line). Compares attributes directly, so any dish name is safe.
 */
export function focusButtonByLabel(label: string): boolean {
  const button = [...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label);
  button?.focus();
  return button !== undefined;
}
