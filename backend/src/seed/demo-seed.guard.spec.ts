import { describe, expect, it } from 'vitest';
import {
  assertConnectedIdentity,
  assertSeedEnvironment,
  assertSeedOwner,
  parseSeedArgs,
  SeedRefusal,
  targetDatabaseUrl,
} from './demo-seed.guard.js';

const OWNER_ID = '01a2abeb-1b9a-7050-9b29-6efebd96baaa';
const ok = [
  '--database=restaurant_test',
  `--owner-id=${OWNER_ID}`,
  '--confirm=restaurant_test',
];

describe('demo seed guard (F21 D2)', () => {
  it('accepts an allowlisted database with a matching confirmation', () => {
    expect(parseSeedArgs(ok)).toEqual({
      database: 'restaurant_test',
      ownerId: OWNER_ID,
    });
    const dev = [
      '--database=restaurant_dev',
      `--owner-id=${OWNER_ID.toUpperCase()}`,
      '--confirm=restaurant_dev',
    ];
    expect(parseSeedArgs(dev)).toEqual({
      database: 'restaurant_dev',
      ownerId: OWNER_ID,
    });
  });

  it.each([
    [
      'unknown database',
      [
        '--database=restaurant_prod',
        `--owner-id=${OWNER_ID}`,
        '--confirm=restaurant_prod',
      ],
    ],
    [
      'schema-check database',
      [
        '--database=restaurant_schema_check',
        `--owner-id=${OWNER_ID}`,
        '--confirm=restaurant_schema_check',
      ],
    ],
    [
      'case variant',
      [
        '--database=Restaurant_Test',
        `--owner-id=${OWNER_ID}`,
        '--confirm=Restaurant_Test',
      ],
    ],
    [
      'confirmation mismatch',
      [
        '--database=restaurant_test',
        `--owner-id=${OWNER_ID}`,
        '--confirm=restaurant_dev',
      ],
    ],
    [
      'missing confirmation',
      ['--database=restaurant_test', `--owner-id=${OWNER_ID}`],
    ],
    [
      'missing owner',
      ['--database=restaurant_test', '--confirm=restaurant_test'],
    ],
    [
      'invalid owner id',
      [
        '--database=restaurant_test',
        '--owner-id=1 OR 1=1',
        '--confirm=restaurant_test',
      ],
    ],
    ['unknown flag', [...ok, '--force']],
    ['repeated flag', [...ok, '--database=restaurant_dev']],
    ['no arguments', []],
  ])('refuses: %s', (_name, argv) => {
    expect(() => parseSeedArgs(argv)).toThrow(SeedRefusal);
  });

  it('refuses NODE_ENV=production and allows development/test', () => {
    expect(() => {
      assertSeedEnvironment({ NODE_ENV: 'production' });
    }).toThrow(SeedRefusal);
    expect(() => {
      assertSeedEnvironment({ NODE_ENV: 'development' });
    }).not.toThrow();
    expect(() => {
      assertSeedEnvironment({});
    }).not.toThrow();
  });

  it('replaces only the database name of DATABASE_URL', () => {
    const url = targetDatabaseUrl(
      'postgresql://restaurant_app:secret@localhost:5432/restaurant_dev?schema=public',
      'restaurant_test',
    );
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/restaurant_test');
    expect(parsed.host).toBe('localhost:5432');
    expect(parsed.username).toBe('restaurant_app');
    expect(parsed.search).toBe('?schema=public');
    expect(() => targetDatabaseUrl('not a url', 'restaurant_test')).toThrow(
      SeedRefusal,
    );
    expect(() =>
      targetDatabaseUrl('mysql://x@localhost/db', 'restaurant_test'),
    ).toThrow(SeedRefusal);
  });

  it('refuses a connected database or role that differs from the confirmed target', () => {
    const args = { database: 'restaurant_test', ownerId: OWNER_ID } as const;
    expect(() => {
      assertConnectedIdentity(args, {
        database: 'restaurant_test',
        role: 'restaurant_app',
      });
    }).not.toThrow();
    expect(() => {
      assertConnectedIdentity(args, {
        database: 'restaurant_dev',
        role: 'restaurant_app',
      });
    }).toThrow(SeedRefusal);
    expect(() => {
      assertConnectedIdentity(args, {
        database: 'restaurant_test',
        role: 'restaurant_migrator',
      });
    }).toThrow(SeedRefusal);
  });

  it('requires an active OWNER as the audit actor', () => {
    const owner = {
      id: OWNER_ID,
      fullName: 'O',
      email: 'o@example.test',
      role: 'OWNER',
      isActive: true,
    };
    expect(() => {
      assertSeedOwner(owner);
    }).not.toThrow();
    expect(() => {
      assertSeedOwner(null);
    }).toThrow(SeedRefusal);
    expect(() => {
      assertSeedOwner({ ...owner, isActive: false });
    }).toThrow(SeedRefusal);
    expect(() => {
      assertSeedOwner({ ...owner, role: 'WAITER' });
    }).toThrow(SeedRefusal);
  });
});
