import { isPlainEmail } from './validation.mjs';

/** Reads and checks the environment once per cold start. Error texts name the setting, never its value. */
export function readConfig(env) {
  const problems = [];
  const tableName = env.DEDUP_TABLE_NAME ?? '';
  if (!/^[A-Za-z0-9_.-]{3,255}$/.test(tableName)) problems.push('DEDUP_TABLE_NAME');
  const fromEmail = env.SES_FROM_EMAIL ?? '';
  if (!isPlainEmail(fromEmail)) problems.push('SES_FROM_EMAIL');
  const minIntervalMs = Number(env.SES_MIN_INTERVAL_MS ?? '1100');
  if (!Number.isInteger(minIntervalMs) || minIntervalMs < 0 || minIntervalMs > 5_000)
    problems.push('SES_MIN_INTERVAL_MS');
  const timeZone = env.EMAIL_TIME_ZONE ?? 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone });
  } catch {
    problems.push('EMAIL_TIME_ZONE');
  }
  if (problems.length > 0) throw new Error(`Invalid configuration: ${problems.join(', ')}`);
  return { tableName, fromEmail, minIntervalMs, timeZone };
}
