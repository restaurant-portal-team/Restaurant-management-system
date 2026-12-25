import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants.js';
import { describe, expect, it } from 'vitest';
import { OutboxRelayService } from '../notifications/outbox-relay.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StockAlertReconciler } from '../stock-alerts/stock-alert-reconciler.js';
import { DemoSeedModule } from './demo-seed.module.js';

const metadata = (key: string): unknown[] =>
  (Reflect.getMetadata(key, DemoSeedModule) as unknown[] | undefined) ?? [];

describe('DemoSeedModule (F21 seed safety review)', () => {
  it('contains only the five write services: no background reconciler, outbox relay, controllers or guards', () => {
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
    expect(providers).not.toContain(OutboxRelayService.name);
    expect(metadata(MODULE_METADATA.CONTROLLERS)).toEqual([]);
    const imports = metadata(MODULE_METADATA.IMPORTS);
    expect(imports).toContain(PrismaModule);
    // ConfigModule.forRoot() is a dynamic module; no other feature module (and so no startup hook) is imported.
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
