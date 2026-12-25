/**
 * Runtime environment validation for the NestJS API.
 *
 * SECURITY:
 * - Error messages name the offending variable only; values are never echoed.
 * - Migration credentials (MIGRATION_DATABASE_URL / SHADOW_DATABASE_URL) must never be present in
 *   the runtime process. Their presence aborts startup (least privilege between runtime and DDL).
 */

export type NodeEnv = 'development' | 'test' | 'production';

export interface AppConfig {
  NODE_ENV: NodeEnv;
  HOST: string;
  PORT: number;
  DATABASE_URL: string;
  CORS_ORIGINS: string[];
  /**
   * F06: trusted public origin of the customer-facing web app, used ONLY to build table ordering links
   * (never derived from Host / X-Forwarded-* headers). https in production; http only for loopback hosts otherwise.
   */
  PUBLIC_WEB_ORIGIN: string;
  THROTTLE_TTL_MS: number;
  THROTTLE_LIMIT: number;
  /** F03 decision D2: absolute session lifetime (default 12 h). */
  SESSION_ABSOLUTE_TTL_MINUTES: number;
  /** F03 decision D2: idle timeout (default 2 h); must not exceed the absolute lifetime. */
  SESSION_IDLE_TIMEOUT_MINUTES: number;
  /**
   * F18: IANA time zone that defines the restaurant's business calendar days for reporting (default Asia/Karachi).
   * Never taken from the browser or the server machine.
   */
  BUSINESS_TIMEZONE: string;
  /** Maintenance Phase 3: S3 image management (disabled by default: placeholders and initials, no AWS call). */
  IMAGES: ImageStorageConfig;
}

/**
 * Maintenance Phase 3. Bucket names and region come from the environment only (directly or injected from Vault).
 * Credentials are NEVER configured here: the AWS SDK default provider chain (EKS Pod Identity, IRSA, ...) is used.
 */
export interface ImageStorageConfig {
  enabled: boolean;
  region: string;
  publicBucket: string;
  privateBucket: string;
  /**
   * Test harness only (S3_TEST_HARNESS_ENABLED=true + S3_TEST_ENDPOINT_URL): a loopback http endpoint of a local fake
   * S3. Rejected in production. When set, the application uses fixed dummy credentials and never resolves real ones.
   */
  testEndpoint: string | null;
}

export class EnvValidationError extends Error {
  constructor(problems: string[]) {
    super(`Invalid environment configuration:\n - ${problems.join('\n - ')}`);
    this.name = 'EnvValidationError';
  }
}

const NODE_ENVS: readonly NodeEnv[] = ['development', 'test', 'production'];
const FORBIDDEN_RUNTIME_VARIABLES = ['MIGRATION_DATABASE_URL', 'SHADOW_DATABASE_URL'] as const;
const DEFAULT_DEV_ORIGIN = 'http://localhost:5173';

function text(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function integer(
  raw: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
  problems: string[],
): number {
  const value = text(raw, key);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || parsed < min || parsed > max) {
    problems.push(`${key} must be an integer between ${min} and ${max}.`);
    return fallback;
  }
  return parsed;
}

function validateDatabaseUrl(value: string | undefined, problems: string[]): string {
  if (value === undefined) {
    problems.push('DATABASE_URL is required.');
    return '';
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    problems.push('DATABASE_URL is not a valid URL.');
    return '';
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    problems.push('DATABASE_URL must use the postgresql:// scheme.');
  }
  if (!parsed.username || !parsed.hostname || parsed.pathname.length <= 1) {
    problems.push('DATABASE_URL must include a user, host and database name.');
  }
  return value;
}

function validateOrigins(value: string | undefined, nodeEnv: NodeEnv, problems: string[]): string[] {
  if (value === undefined) {
    if (nodeEnv === 'production') {
      problems.push('CORS_ORIGIN is required in production.');
      return [];
    }
    return [DEFAULT_DEV_ORIGIN];
  }

  const origins: string[] = [];
  for (const entry of value.split(',')) {
    const candidate = entry.trim();
    if (candidate === '*') {
      problems.push('CORS_ORIGIN must list explicit origins; "*" is not allowed.');
      continue;
    }
    try {
      const url = new URL(candidate);
      const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
      if (!isHttp || url.origin !== candidate.replace(/\/$/, '')) {
        problems.push('CORS_ORIGIN entries must be bare http(s) origins (scheme://host[:port]).');
        continue;
      }
      origins.push(url.origin);
    } catch {
      problems.push('CORS_ORIGIN contains an invalid origin.');
    }
  }
  return origins;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** F06: exact origin (scheme://host[:port]) with no path, query, fragment or credentials. */
function validatePublicWebOrigin(value: string | undefined, nodeEnv: NodeEnv, problems: string[]): string {
  const name = 'PUBLIC_WEB_ORIGIN';
  if (value === undefined) {
    problems.push(`${name} is required (the public web origin used for table ordering links).`);
    return '';
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    problems.push(`${name} is not a valid URL.`);
    return '';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    problems.push(`${name} must use https:// (or http:// for localhost outside production).`);
    return '';
  }
  if (url.username !== '' || url.password !== '' || url.origin !== value) {
    problems.push(`${name} must be a bare origin (scheme://host[:port]) without path, query, fragment or credentials.`);
    return '';
  }
  if (url.protocol === 'http:' && (nodeEnv === 'production' || !LOOPBACK_HOSTS.has(url.hostname))) {
    problems.push(`${name} must use https:// (http:// is allowed only for localhost outside production).`);
    return '';
  }
  return url.origin;
}

export const DEFAULT_BUSINESS_TIMEZONE = 'Asia/Karachi';

/** F18: an IANA zone name (Area/Location, or UTC) that this runtime's ICU data knows. */
function validateBusinessTimezone(value: string | undefined, problems: string[]): string {
  if (value === undefined) return DEFAULT_BUSINESS_TIMEZONE;
  const shaped = value === 'UTC' || /^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){1,2}$/.test(value);
  let known = false;
  if (shaped) {
    try {
      known = new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone !== '';
    } catch {
      known = false;
    }
  }
  if (!known) {
    problems.push('BUSINESS_TIMEZONE must be a valid IANA time zone such as Asia/Karachi.');
    return DEFAULT_BUSINESS_TIMEZONE;
  }
  return value;
}

const BUCKET_NAME = /^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/;
const AWS_REGION_NAME = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/;

function flag(raw: Record<string, unknown>, key: string, problems: string[]): boolean {
  const value = text(raw, key);
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  problems.push(`${key} must be true or false.`);
  return false;
}

/** Maintenance Phase 3: validated only when enabled, so disabled mode needs no AWS variable at all. */
function validateImageStorage(raw: Record<string, unknown>, nodeEnv: NodeEnv, problems: string[]): ImageStorageConfig {
  const enabled = flag(raw, 'S3_IMAGE_MANAGEMENT_ENABLED', problems);
  const harness = flag(raw, 'S3_TEST_HARNESS_ENABLED', problems);
  const endpointRaw = text(raw, 'S3_TEST_ENDPOINT_URL');
  const config: ImageStorageConfig = { enabled, region: '', publicBucket: '', privateBucket: '', testEndpoint: null };

  if (harness || endpointRaw !== undefined) {
    if (nodeEnv === 'production') {
      problems.push('S3_TEST_HARNESS_ENABLED and S3_TEST_ENDPOINT_URL are test-only and are rejected in production.');
    } else if (!harness || endpointRaw === undefined) {
      problems.push('S3_TEST_ENDPOINT_URL requires S3_TEST_HARNESS_ENABLED=true (and the reverse).');
    } else {
      let url: URL | undefined;
      try {
        url = new URL(endpointRaw);
      } catch {
        url = undefined;
      }
      if (url?.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname) || url.origin !== endpointRaw) {
        problems.push('S3_TEST_ENDPOINT_URL must be a bare http:// loopback origin (localhost, 127.0.0.1 or [::1]).');
      } else {
        config.testEndpoint = url.origin;
      }
    }
  }
  if (!enabled) return config;

  const region = text(raw, 'AWS_REGION');
  const publicBucket = text(raw, 'S3_PUBLIC_BUCKET_NAME');
  const privateBucket = text(raw, 'S3_PRIVATE_BUCKET_NAME');
  if (region === undefined || !AWS_REGION_NAME.test(region)) {
    problems.push('AWS_REGION is required when S3_IMAGE_MANAGEMENT_ENABLED=true and must look like eu-west-1.');
  } else {
    config.region = region;
  }
  for (const [key, value] of [
    ['S3_PUBLIC_BUCKET_NAME', publicBucket],
    ['S3_PRIVATE_BUCKET_NAME', privateBucket],
  ] as const) {
    if (value === undefined || !BUCKET_NAME.test(value) || value.includes('--') || value.startsWith('xn--')) {
      problems.push(
        `${key} is required when S3_IMAGE_MANAGEMENT_ENABLED=true: 3-63 lowercase letters, digits or hyphens (no dots).`,
      );
    }
  }
  if (publicBucket !== undefined && publicBucket === privateBucket) {
    problems.push('S3_PUBLIC_BUCKET_NAME and S3_PRIVATE_BUCKET_NAME must be different buckets.');
  }
  config.publicBucket = publicBucket ?? '';
  config.privateBucket = privateBucket ?? '';
  return config;
}

export function validateEnv(raw: Record<string, unknown>): AppConfig {
  const problems: string[] = [];

  for (const key of FORBIDDEN_RUNTIME_VARIABLES) {
    if (raw[key] !== undefined) {
      problems.push(
        `${key} must not be loaded into the runtime API. Keep migration credentials in backend/.env.migrate (Prisma CLI only).`,
      );
    }
  }

  const nodeEnvRaw = text(raw, 'NODE_ENV') ?? 'development';
  let nodeEnv: NodeEnv = 'development';
  if ((NODE_ENVS as readonly string[]).includes(nodeEnvRaw)) {
    nodeEnv = nodeEnvRaw as NodeEnv;
  } else {
    problems.push(`NODE_ENV must be one of: ${NODE_ENVS.join(', ')}.`);
  }

  const config: AppConfig = {
    NODE_ENV: nodeEnv,
    HOST: text(raw, 'HOST') ?? '127.0.0.1',
    PORT: integer(raw, 'PORT', 3000, 1, 65535, problems),
    DATABASE_URL: validateDatabaseUrl(text(raw, 'DATABASE_URL'), problems),
    CORS_ORIGINS: validateOrigins(text(raw, 'CORS_ORIGIN'), nodeEnv, problems),
    PUBLIC_WEB_ORIGIN: validatePublicWebOrigin(text(raw, 'PUBLIC_WEB_ORIGIN'), nodeEnv, problems),
    THROTTLE_TTL_MS: integer(raw, 'THROTTLE_TTL_MS', 60_000, 1_000, 3_600_000, problems),
    THROTTLE_LIMIT: integer(raw, 'THROTTLE_LIMIT', 100, 1, 100_000, problems),
    SESSION_ABSOLUTE_TTL_MINUTES: integer(raw, 'SESSION_ABSOLUTE_TTL_MINUTES', 720, 5, 1_440, problems),
    SESSION_IDLE_TIMEOUT_MINUTES: integer(raw, 'SESSION_IDLE_TIMEOUT_MINUTES', 120, 5, 1_440, problems),
    BUSINESS_TIMEZONE: validateBusinessTimezone(text(raw, 'BUSINESS_TIMEZONE'), problems),
    IMAGES: validateImageStorage(raw, nodeEnv, problems),
  };

  if (config.SESSION_IDLE_TIMEOUT_MINUTES > config.SESSION_ABSOLUTE_TTL_MINUTES) {
    problems.push('SESSION_IDLE_TIMEOUT_MINUTES must not exceed SESSION_ABSOLUTE_TTL_MINUTES.');
  }

  if (problems.length > 0) {
    throw new EnvValidationError(problems);
  }
  return config;
}
