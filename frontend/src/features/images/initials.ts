/**
 * Unicode-safe initials (Maintenance Phase 3): first grapheme of the first and last word, upper-cased.
 * "Zainab Mujahid" -> "ZM", "Mahnoor Ali" -> "MA", "Sara" -> "S". Combining marks and emoji stay whole.
 */
function firstGrapheme(word: string): string {
  if (typeof Intl.Segmenter === 'function') {
    const first = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(word)[Symbol.iterator]().next();
    return first.done ? '' : first.value.segment;
  }
  return Array.from(word)[0] ?? '';
}

export function initialsOf(fullName: string): string {
  const words = fullName.normalize('NFC').trim().split(/\s+/u).filter(Boolean);
  const first = words[0];
  if (first === undefined) return '?';
  const last = words.length > 1 ? words[words.length - 1] : undefined;
  return (firstGrapheme(first) + (last ? firstGrapheme(last) : '')).toLocaleUpperCase();
}

/**
 * Deterministic background per user id (stable across sessions and renames). Every colour keeps white text at a
 * WCAG AA contrast ratio of at least 4.5:1 in both themes.
 */
export const AVATAR_COLORS = [
  'bg-brand-700',
  'bg-emerald-700',
  'bg-sky-700',
  'bg-violet-700',
  'bg-rose-700',
  'bg-teal-700',
  'bg-indigo-700',
  'bg-amber-800',
] as const;

export function avatarColor(seed: string): (typeof AVATAR_COLORS)[number] {
  let hash = 0;
  for (const ch of seed) hash = (Math.imul(hash, 31) + (ch.codePointAt(0) ?? 0)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length] ?? 'bg-brand-700';
}
