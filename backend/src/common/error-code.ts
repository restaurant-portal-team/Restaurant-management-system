/**
 * A short machine-readable code for logs: an error's name or code, never its message, which may contain addresses,
 * request data or connection details.
 */
export function errorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'UNKNOWN';
  const { code, name } = error as { code?: unknown; name?: unknown };
  for (const value of [code, name]) {
    if (typeof value === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(value) && value !== 'Error') return value;
  }
  return 'UNKNOWN';
}
