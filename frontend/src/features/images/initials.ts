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
  // Ember & Stone earth tones (MP4); measured white-text contrast 6.29-8.87:1.
  'bg-brand-700',
  'bg-[#2f6b4f]',
  'bg-[#3f5e74]',
  'bg-[#7b3f5a]',
  'bg-[#7a4e2d]',
  'bg-[#2f6366]',
  'bg-[#57534e]',
  'bg-[#5a6528]',
] as const;

export function avatarColor(seed: string): (typeof AVATAR_COLORS)[number] {
  let hash = 0;
  for (const ch of seed) hash = (Math.imul(hash, 31) + (ch.codePointAt(0) ?? 0)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length] ?? 'bg-brand-700';
}
