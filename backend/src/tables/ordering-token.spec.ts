import { randomBytes } from 'node:crypto';
import {
  buildOrderingUrl,
  generateOrderingToken,
  hashOrderingToken,
  isCanonicalOrderingToken,
  isOrderingTokenHash,
  ORDERING_TOKEN_PATTERN,
} from './ordering-token.js';

describe('F06 ordering tokens', () => {
  it('generates 43-character canonical base64url tokens from 32 random bytes, hashed with SHA-256 hex', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const { token, tokenHash } = generateOrderingToken();
      expect(token).toMatch(ORDERING_TOKEN_PATTERN);
      expect(isCanonicalOrderingToken(token)).toBe(true);
      expect(Buffer.from(token, 'base64url')).toHaveLength(32);
      expect(tokenHash).toBe(hashOrderingToken(token));
      expect(isOrderingTokenHash(tokenHash)).toBe(true);
      expect(tokenHash).not.toContain(token);
      seen.add(token);
    }
    expect(seen.size).toBe(200);
  });

  it('hashes the UTF-8 token deterministically (lowercase hex SHA-256)', () => {
    expect(hashOrderingToken('A'.repeat(43))).toBe(hashOrderingToken('A'.repeat(43)));
    expect(hashOrderingToken('A'.repeat(43))).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accepts only the canonical spelling of the last character', () => {
    const token = randomBytes(32).toString('base64url');
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const variants = Array.from(alphabet, (c) => token.slice(0, 42) + c);
    const canonical = variants.filter((v) => isCanonicalOrderingToken(v));
    // 32 bytes = 256 bits; the last base64 character carries 4 bits, so exactly 16 of 64 spellings are canonical.
    expect(canonical).toHaveLength(16);
    expect(canonical).toContain(token);
  });

  it.each([
    ['42 characters', 'A'.repeat(42)],
    ['44 characters', 'A'.repeat(44)],
    ['standard base64 +', `${'A'.repeat(42)}+`],
    ['standard base64 /', `${'A'.repeat(41)}/A`],
    ['padding', `${'A'.repeat(42)}=`],
    ['leading space', ` ${'A'.repeat(42)}`],
    ['trailing newline', `${'A'.repeat(43)}\n`],
    ['unicode', `${'A'.repeat(42)}é`],
    ['non-canonical last character', `${'A'.repeat(42)}B`],
    ['empty', ''],
  ])('rejects %s', (_label, value) => {
    expect(isCanonicalOrderingToken(value)).toBe(false);
  });

  it.each([null, undefined, 42, {}, ['x']])('rejects non-strings (%s)', (value) => {
    expect(isCanonicalOrderingToken(value)).toBe(false);
  });

  it('builds the customer link from the configured origin with the token in the fragment', () => {
    expect(buildOrderingUrl('https://restonex.example.com', 'tok')).toBe('https://restonex.example.com/menu#table=tok');
  });
});
