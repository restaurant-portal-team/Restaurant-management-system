import { EnvValidationError, validateEnv } from './env.validation.js';

const SECRET = 'Sup3r-Secret-Pw';
const validRaw = {
  NODE_ENV: 'development',
  PORT: '3000',
  DATABASE_URL: `postgresql://restaurant_app:${SECRET}@127.0.0.1:5432/restaurant_dev?schema=public`,
  CORS_ORIGIN: 'http://localhost:5173',
  PUBLIC_WEB_ORIGIN: 'http://localhost:5173',
};

function errorMessage(raw: Record<string, unknown>): string {
  try {
    validateEnv(raw);
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(EnvValidationError);
    return (error as Error).message;
  }
  throw new Error('expected validation to fail');
}

describe('validateEnv', () => {
  it('accepts a valid development configuration with safe defaults', () => {
    const config = validateEnv(validRaw);
    expect(config).toMatchObject({
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: 3000,
      CORS_ORIGINS: ['http://localhost:5173'],
      THROTTLE_TTL_MS: 60_000,
      THROTTLE_LIMIT: 100,
    });
  });

  it('requires DATABASE_URL and never echoes values in errors', () => {
    expect(errorMessage({ ...validRaw, DATABASE_URL: undefined })).toContain(
      'DATABASE_URL is required',
    );
    const message = errorMessage({ ...validRaw, DATABASE_URL: `mysql://x:${SECRET}@h/db` });
    expect(message).toContain('DATABASE_URL');
    expect(message).not.toContain(SECRET);
  });

  it('refuses to start when migration credentials leak into the runtime environment', () => {
    for (const key of ['MIGRATION_DATABASE_URL', 'SHADOW_DATABASE_URL']) {
      const message = errorMessage({ ...validRaw, [key]: `postgresql://m:${SECRET}@h/db` });
      expect(message).toContain(`${key} must not be loaded into the runtime API`);
      expect(message).not.toContain(SECRET);
    }
  });

  it('rejects wildcard or malformed CORS origins', () => {
    expect(errorMessage({ ...validRaw, CORS_ORIGIN: '*' })).toContain('"*" is not allowed');
    expect(errorMessage({ ...validRaw, CORS_ORIGIN: 'http://localhost:5173/path' })).toContain(
      'bare http(s) origins',
    );
    expect(errorMessage({ ...validRaw, CORS_ORIGIN: 'ftp://x' })).toContain('CORS_ORIGIN');
  });

  it('supports multiple explicit origins', () => {
    const config = validateEnv({
      ...validRaw,
      CORS_ORIGIN: 'http://localhost:5173, https://portal.example.test',
    });
    expect(config.CORS_ORIGINS).toEqual(['http://localhost:5173', 'https://portal.example.test']);
  });

  it('requires CORS_ORIGIN in production', () => {
    expect(errorMessage({ ...validRaw, NODE_ENV: 'production', CORS_ORIGIN: undefined })).toContain(
      'CORS_ORIGIN is required in production',
    );
  });

  it('validates NODE_ENV and numeric settings', () => {
    expect(errorMessage({ ...validRaw, NODE_ENV: 'staging' })).toContain('NODE_ENV');
    expect(errorMessage({ ...validRaw, PORT: '70000' })).toContain('PORT');
    expect(errorMessage({ ...validRaw, PORT: '30a' })).toContain('PORT');
  });

  it('defaults session lifetimes to 12 h absolute / 2 h idle (F03 decision D2)', () => {
    expect(validateEnv(validRaw)).toMatchObject({
      SESSION_ABSOLUTE_TTL_MINUTES: 720,
      SESSION_IDLE_TIMEOUT_MINUTES: 120,
    });
  });

  describe('PUBLIC_WEB_ORIGIN (F06)', () => {
    it('is required and returned as a bare origin', () => {
      expect(validateEnv(validRaw).PUBLIC_WEB_ORIGIN).toBe('http://localhost:5173');
      expect(errorMessage({ ...validRaw, PUBLIC_WEB_ORIGIN: undefined })).toContain('PUBLIC_WEB_ORIGIN is required');
      expect(errorMessage({ ...validRaw, PUBLIC_WEB_ORIGIN: '   ' })).toContain('PUBLIC_WEB_ORIGIN is required');
    });

    it('accepts https anywhere and http only for loopback hosts outside production', () => {
      expect(validateEnv({ ...validRaw, PUBLIC_WEB_ORIGIN: 'https://restonex.example.com' }).PUBLIC_WEB_ORIGIN).toBe(
        'https://restonex.example.com',
      );
      expect(validateEnv({ ...validRaw, PUBLIC_WEB_ORIGIN: 'https://portal.example.com:8443' }).PUBLIC_WEB_ORIGIN).toBe(
        'https://portal.example.com:8443',
      );
      expect(validateEnv({ ...validRaw, PUBLIC_WEB_ORIGIN: 'http://127.0.0.1:5173' }).PUBLIC_WEB_ORIGIN).toBe(
        'http://127.0.0.1:5173',
      );
      expect(errorMessage({ ...validRaw, PUBLIC_WEB_ORIGIN: 'http://192.168.1.20:5173' })).toContain('https://');
      expect(
        errorMessage({
          ...validRaw,
          NODE_ENV: 'production',
          CORS_ORIGIN: 'https://a.example',
          PUBLIC_WEB_ORIGIN: 'http://localhost:5173',
        }),
      ).toContain('PUBLIC_WEB_ORIGIN must use https://');
      expect(
        validateEnv({
          ...validRaw,
          NODE_ENV: 'production',
          CORS_ORIGIN: 'https://a.example',
          PUBLIC_WEB_ORIGIN: 'https://a.example',
        }).PUBLIC_WEB_ORIGIN,
      ).toBe('https://a.example');
    });

    it.each([
      'https://restonex.example.com/',
      'https://restonex.example.com/menu',
      'https://restonex.example.com?x=1',
      'https://restonex.example.com#frag',
      'https://user:pw@restonex.example.com',
      'HTTPS://Restonex.Example.com',
      'ftp://restonex.example.com',
      'javascript:alert(1)',
      'not a url',
    ])('rejects %s', (value) => {
      expect(errorMessage({ ...validRaw, PUBLIC_WEB_ORIGIN: value })).toContain('PUBLIC_WEB_ORIGIN');
    });

    it('never echoes the value in errors', () => {
      expect(errorMessage({ ...validRaw, PUBLIC_WEB_ORIGIN: `https://u:${SECRET}@h.example` })).not.toContain(SECRET);
    });
  });

  it('rejects out-of-range session settings and an idle timeout longer than the lifetime', () => {
    expect(errorMessage({ ...validRaw, SESSION_ABSOLUTE_TTL_MINUTES: '2' })).toContain(
      'SESSION_ABSOLUTE_TTL_MINUTES',
    );
    expect(
      errorMessage({ ...validRaw, SESSION_ABSOLUTE_TTL_MINUTES: '60', SESSION_IDLE_TIMEOUT_MINUTES: '90' }),
    ).toContain('must not exceed');
  });

  describe('stock emails (F17)', () => {
    const queue = 'https://sqs.eu-west-1.amazonaws.com/000000000000/restaurant-low-stock';
    const on = { ...validRaw, STOCK_EMAIL_ENABLED: 'true', STOCK_EMAIL_QUEUE_URL: queue, AWS_REGION: 'eu-west-1' };

    it('is disabled by default and then ignores the AWS settings', () => {
      const off = { STOCK_EMAIL_ENABLED: false, STOCK_EMAIL_QUEUE_URL: '', AWS_REGION: '' };
      expect(validateEnv(validRaw)).toMatchObject(off);
      expect(validateEnv({ ...on, STOCK_EMAIL_ENABLED: 'false', STOCK_EMAIL_QUEUE_URL: 'x' })).toMatchObject(off);
    });

    it('requires a queue URL and matching region when enabled, and never echoes them', () => {
      expect(validateEnv(on)).toMatchObject({ STOCK_EMAIL_ENABLED: true, STOCK_EMAIL_QUEUE_URL: queue });
      expect(errorMessage({ ...on, AWS_REGION: undefined })).toContain('AWS_REGION is required');
      for (const url of [undefined, 'http://sqs.eu-west-1.amazonaws.com/000000000000/q', 'https://evil.example/q', queue.replace('eu-west-1', 'us-east-1')]) {
        const message = errorMessage({ ...on, STOCK_EMAIL_QUEUE_URL: url });
        expect(message).toContain('STOCK_EMAIL_QUEUE_URL must be');
        expect(message).not.toContain('evil.example');
      }
      expect(errorMessage({ ...on, STOCK_EMAIL_ENABLED: 'yes' })).toContain('must be true or false');
    });
  });

  describe('BUSINESS_TIMEZONE (F18)', () => {
    it('defaults to Asia/Karachi and accepts valid IANA zones', () => {
      expect(validateEnv(validRaw).BUSINESS_TIMEZONE).toBe('Asia/Karachi');
      expect(validateEnv({ ...validRaw, BUSINESS_TIMEZONE: '  ' }).BUSINESS_TIMEZONE).toBe('Asia/Karachi');
      for (const zone of ['UTC', 'Europe/London', 'America/Argentina/Buenos_Aires', 'Asia/Kolkata']) {
        expect(validateEnv({ ...validRaw, BUSINESS_TIMEZONE: zone }).BUSINESS_TIMEZONE).toBe(zone);
      }
    });

    it('rejects unknown, malformed or offset-style values without echoing them', () => {
      for (const zone of ['Mars/Olympus', 'Asia/Karachy', 'PKT', '+05:00', 'local', '../etc/passwd', 'Asia/<script>']) {
        const message = errorMessage({ ...validRaw, BUSINESS_TIMEZONE: zone });
        expect(message).toContain('BUSINESS_TIMEZONE must be a valid IANA time zone');
        expect(message).not.toContain(zone);
      }
    });
  });
});
