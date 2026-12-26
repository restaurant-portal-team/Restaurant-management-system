/**
 * Maintenance Phase 3: image URLs come from the API (public S3 URLs or short-lived presigned URLs). Only absolute
 * http(s) URLs without embedded credentials are ever placed in an <img src>; anything else is treated as "no image".
 * Responses from servers without image support (no field) also map to null.
 */
export function parseImageUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Accepted upload types and limits (the server re-checks everything; this only gives early, friendly feedback). */
export const ACCEPTED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const ACCEPT_ATTRIBUTE = ACCEPTED_IMAGE_TYPES.join(',');
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Early client-side check of a picked file. Returns a user-facing problem, or null. */
export function imageFileProblem(file: File): string | null {
  if (!(ACCEPTED_IMAGE_TYPES as readonly string[]).includes(file.type)) {
    return 'Choose a JPG, PNG or WebP image.';
  }
  if (file.size === 0) return 'This file is empty.';
  if (file.size > MAX_IMAGE_BYTES) return 'The image must be 5 MB or smaller.';
  return null;
}
