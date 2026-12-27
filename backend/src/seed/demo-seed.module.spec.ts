import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants.js';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StockAlertReconciler } from '../stock-alerts/stock-alert-reconciler.js';

let DemoSeedModule: typeof import('./demo-seed.module.js').DemoSeedModule;

const metadata = (key: string): unknown[] =>
  (Reflect.getMetadata(key, DemoSeedModule) as unknown[] | undefined) ?? [];

describe('DemoSeedModule (F21 seed safety review)', () => {
  beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'test');

    vi.stubEnv(
      'DATABASE_URL',
      'postgresql://restaurant_app:ci-placeholder@127.0.0.1:5432/restaurant_test?schema=public',
    );

    vi.stubEnv('PUBLIC_WEB_ORIGIN', 'http://localhost:5173');
    vi.stubEnv('CORS_ORIGIN', 'http://localhost:5173');
    vi.stubEnv('S3_IMAGE_MANAGEMENT_ENABLED', 'false');

    ({ DemoSeedModule } = await import('./demo-seed.module.js'));

    await Promise.all(metadata(MODULE_METADATA.IMPORTS));
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it('contains only the five write services: no background reconciler, controllers or guards', () => {
    const providers = metadata(MODULE_METADATA.PROVIDERS).map(
      (p) => (p as { name: string }).name,
    );

    expect(providers.sort()).toEqual(
      [
        'IngredientsService',
        'MenuService',
        'RecipesService',
        'StaffService',
        'TablesService',
      ].sort(),
    );

    expect(providers).not.toContain(StockAlertReconciler.name);
    expect(metadata(MODULE_METADATA.CONTROLLERS)).toEqual([]);

    const imports = metadata(MODULE_METADATA.IMPORTS);

    expect(imports).toContain(PrismaModule);
    expect(imports).toHaveLength(2);
  });

  it('none of its providers has an application startup hook that could write', () => {
    for (const provider of metadata(MODULE_METADATA.PROVIDERS)) {
      const proto = (provider as { prototype: object }).prototype;

      expect('onApplicationBootstrap' in proto).toBe(false);
      expect('onModuleInit' in proto).toBe(false);
    }
  });
});