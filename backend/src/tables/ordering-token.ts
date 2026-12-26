import { createHash, randomBytes } from 'node:crypto';

/**
 * F06 table ordering tokens (human-approved 2026-12-02).
 *
 * Canonical format: 32 cryptographically random bytes, base64url WITHOUT padding = exactly 43 characters
 * from [A-Za-z0-9_-]. Canonical means decoding yields 32 bytes AND re-encoding yields the identical string
 * (this rejects the 3 alternative spellings of the last character, padding, whitespace and other alphabets).
 *
 * Storage: only the lowercase hex SHA-256 of the UTF-8 token (64 characters) is stored in
 * restaurant_tables.ordering_token_hash. The raw token is never stored, logged or returned except once in the
 * create/rotate response. The hash is never returned by any API.
 */
export const ORDERING_TOKEN_BYTES = 32;
export const ORDERING_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

export function isCanonicalOrderingToken(value: unknown): value is string {
  if (typeof value !== 'string' || !ORDERING_TOKEN_PATTERN.test(value)) return false;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === ORDERING_TOKEN_BYTES && bytes.toString('base64url') === value;
}

export function hashOrderingToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function isOrderingTokenHash(value: unknown): boolean {
  return typeof value === 'string' && HASH_PATTERN.test(value);
}

export function generateOrderingToken(): { token: string; tokenHash: string } {
  const token = randomBytes(ORDERING_TOKEN_BYTES).toString('base64url');
  return { token, tokenHash: hashOrderingToken(token) };
}

/**
 * Customer ordering link. The origin comes ONLY from validated configuration (PUBLIC_WEB_ORIGIN), never from
 * request headers. The token travels in the URL fragment, which browsers never send to servers or in Referer.
 */
export function buildOrderingUrl(publicWebOrigin: string, token: string): string {
  return `${publicWebOrigin}/menu#table=${token}`;
}
