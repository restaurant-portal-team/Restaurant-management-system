/** F21 cancellation reason rules, mirrored from the server for early feedback (the server decides). */
export const CANCEL_REASON_MIN = 3;
export const CANCEL_REASON_MAX = 300;
const CONTROL_CHARACTERS = /\p{Cc}/u;

/** Mirrors the server (NFC, trim, collapse spaces, no control characters, 3-300 characters). The server decides. */
export function cancelReasonError(raw: string): string | null {
  if (CONTROL_CHARACTERS.test(raw)) return 'Use one line without tabs or line breaks.';
  const length = Array.from(normalizeReason(raw)).length;
  if (length < CANCEL_REASON_MIN) return `Enter a reason of at least ${String(CANCEL_REASON_MIN)} characters.`;
  if (length > CANCEL_REASON_MAX) return `Use at most ${String(CANCEL_REASON_MAX)} characters.`;
  return null;
}
export const normalizeReason = (raw: string) => raw.normalize('NFC').trim().replace(/\s+/gu, ' ');
