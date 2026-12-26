/**
 * F17 dashboard stock alerts against real PostgreSQL. SEPARATE APPROVAL REQUIRED (Gate 3).
 *
 * Runs as restaurant_app @ restaurant_test only (connectIsolated refuses anything else), after the F17 migration and
 * the REVOKE DELETE hardening. Maintenance Phase 2 removed the e-mail path and dropped notification_outbox; the last
 * test checks that the table no longer exists.
 * PERMANENT DATA: each run leaves its own 4 throw-away ingredients (archived at the end through IngredientsService,
 * after an ownership check) with their movements and alerts, because the runtime role cannot delete them.
 * Isolation (F17 integration, Gate 3): a capacity preflight refuses to start without room for the 4 ingredients, and
 * the reconciler test scans only this run's ingredients (see scopedReconciler); it asserts that no other fixture's
 * alert changes.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { AppConfig } from '../../src/config/env.validation.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { IngredientsService } from '../../src/ingredients/ingredients.service.js';
import { InventoryService } from '../../src/inventory/inventory.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { StockAlertReconciler } from '../../src/stock-alerts/stock-alert-reconciler.js';
import { StockAlertsService } from '../../src/stock-alerts/stock-alerts.service.js';
import {
  archiveThroughService,
  assertIngredientCapacity,
  assertNoUntrackedRunIngredients,
  assertRetainedArchivedWithoutOpenAlerts,
  type CleanupStep,
  connectIsolated,
  type OwnedIngredient,
  ownedIngredients,
  runCleanup,
} from './isolated-db.ts';

const RUN = `zz-f17-${randomBytes(4).toString('hex')}`;
/** Number of ingredient() calls below; checked against the service limit before anything is created. */
const RUN_INGREDIENTS = 4;
const NO_ROW = '00000000-0000-7000-8000-000000000000';
const config = { get: () => 'test' } as unknown as ConfigService<AppConfig, true>;

describe('F17 stock alerts (restaurant_app @ restaurant_test)', () => {
  let prisma: PrismaClient;
  /** Set only once a client really exists, so afterAll can tell a partial beforeAll apart. */
  let connected: PrismaClient | undefined;
  let ingredients: IngredientsService;
  let inventory: InventoryService;
  let actor: AuthenticatedStaff;
  const created: string[] = [];

  async function ingredient(stock: string): Promise<string> {
    const made = await ingredients.create(
      { name: `${RUN} ${String(created.length)}`, unit: 'G', initialStock: stock, minimumStock: '100' },
      actor,
    );
    created.push(made.id);
    return made.id;
  }
  async function change(id: string, type: 'WASTE' | 'STOCK_IN' | 'ADJUSTMENT', value: string) {
    const row = await prisma.ingredient.findUniqueOrThrow({ where: { id } });
    return inventory.adjust(
      {
        ingredientId: id,
        type,
        ...(type === 'ADJUSTMENT' ? { countedStock: value } : { quantity: value }),
        reason: RUN,
        expectedStock: row.stockQuantity.toFixed(3),
        expectedStockVersion: row.stockVersion.toString(),
      },
      randomUUID(),
      actor,
    );
  }
  const alertsOf = (id: string) =>
    prisma.stockAlert.findMany({
      where: { ingredientId: id },
      orderBy: { openedAt: 'asc' },
    });
  /**
   * The real reconciler, whose ingredient scan sees only this run's ingredients. Every selection path of reconcile()
   * was checked: (1) the batch scan is this.prisma.ingredient.findMany - scoped here; (2) correct(id) locks with raw
   * SQL "WHERE id = <id> FOR UPDATE SKIP LOCKED", only for an id returned by that scan; (3) syncStockAlerts(tx, [id])
   * reads and writes only rows of that id. No raw query selects ingredients by itself, so the scope does not depend
   * on the extension reaching the interactive transaction. Locks, SKIP LOCKED and transactions remain real PostgreSQL.
   */
  function scopedReconciler() {
    const scoped = prisma.$extends({
      query: {
        ingredient: {
          findMany: ({ args, query }) =>
            query({ ...args, where: { AND: [args.where ?? {}, { id: { in: [...created] } }] } }),
        },
      },
    });
    return new StockAlertReconciler(scoped as unknown as PrismaService, config);
  }
  /** Alerts of every other fixture, to prove that this run changed none of them. */
  const foreignAlerts = () =>
    prisma.stockAlert.findMany({
      where: { ingredientId: { notIn: [...created] } },
      select: { id: true, openKey: true, severity: true, version: true, resolvedAt: true },
      orderBy: { id: 'asc' },
    });

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    prisma = await connectIsolated();
    connected = prisma;
    ingredients = new IngredientsService(prisma as unknown as PrismaService);
    inventory = new InventoryService(prisma as unknown as PrismaService);
    await assertIngredientCapacity(prisma, RUN_INGREDIENTS, 'F17');
    const user = await prisma.user.findFirstOrThrow({ select: { id: true }, orderBy: { createdAt: 'asc' } });
    actor = { id: user.id, fullName: 'Test', email: 'owner@example.com', role: 'OWNER', sessionId: 'x' };
  }, 60_000);

  afterAll(async () => {
    let owned: OwnedIngredient[] = [];
    const steps: CleanupStep[] =
      connected === undefined
        ? []
        : [
            {
              name: 'ingredient ownership',
              run: async () => {
                owned = await ownedIngredients(prisma, created, RUN);
              },
            },
            {
              name: 'archive ingredients',
              after: ['ingredient ownership'],
              run: () => archiveThroughService(ingredients, owned, actor),
            },
            {
              name: 'verify cleanup',
              after: ['archive ingredients'],
              run: async () => {
                await assertNoUntrackedRunIngredients(prisma, RUN, created);
                await assertRetainedArchivedWithoutOpenAlerts(prisma, created);
              },
            },
          ];
    await runCleanup('F17', connected, steps);
  }, 60_000);

  it('follows the whole lifecycle with one open episode at a time', async () => {
    const id = await ingredient('150');
    await change(id, 'WASTE', '100');
    await change(id, 'WASTE', '50');
    await change(id, 'STOCK_IN', '100');
    await change(id, 'WASTE', '1');
    const [first, second, ...rest] = await alertsOf(id);
    expect(rest).toHaveLength(0);
    expect(first).toMatchObject({ openKey: null, severity: 'OUT_OF_STOCK', version: 2, resolution: 'STOCK_RECOVERED' });
    expect(second).toMatchObject({ openKey: id, severity: 'LOW_STOCK', version: 1 });
  });

  it('concurrent stock changes and reconcilers create one episode', async () => {
    const id = await ingredient('150');
    const reconcile = () => scopedReconciler().reconcile();
    const othersBefore = await foreignAlerts();
    const results = await Promise.allSettled([
      change(id, 'WASTE', '60'),
      change(id, 'WASTE', '60'),
      change(id, 'WASTE', '60'),
      reconcile(),
      reconcile(),
    ]);
    expect(results.slice(0, 3).filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const alerts = await alertsOf(id);
    expect(alerts).toHaveLength(1);
    expect(await foreignAlerts()).toEqual(othersBefore);
  });

  it('marks only the seen version as read', async () => {
    const id = await ingredient('150');
    const service = new StockAlertsService(prisma as unknown as PrismaService);
    await change(id, 'WASTE', '100');
    const [alert] = await alertsOf(id);
    if (!alert) throw new Error('no alert');
    await change(id, 'WASTE', '50');
    expect((await service.markRead([{ id: alert.id, version: 1 }], actor.id)).marked).toBe(0);
    expect((await service.markRead([{ id: alert.id, version: 2 }], actor.id)).marked).toBe(1);
    const row = (await service.list()).alerts.find((a) => a.id === alert.id);
    expect(row).toMatchObject({ isRead: true, stockStatus: 'OUT_OF_STOCK', stockQuantity: '0.000' });
  });

  it('Maintenance Phase 2: the e-mail outbox table and its enum no longer exist', async () => {
    const [row] = await prisma.$queryRaw<{ table: string | null; enum: boolean }[]>`
      SELECT to_regclass('public.notification_outbox')::text AS "table",
             EXISTS (SELECT 1 FROM pg_type WHERE typname = 'notification_outbox_status') AS "enum"`;
    expect(row).toEqual({ table: null, enum: false });
  });

  it('the database refuses deletes, a second open episode and inconsistent rows', async () => {
    const id = await ingredient('50');
    await expect(prisma.$executeRaw`DELETE FROM stock_alerts WHERE id = ${NO_ROW}::uuid`).rejects.toThrow(
      /42501|denied/,
    );
    const second = prisma.stockAlert.create({ data: { ingredientId: id, openKey: id, severity: 'LOW_STOCK' } });
    await expect(second).rejects.toMatchObject({ code: 'P2002' });
    const [alert] = await alertsOf(id);
    if (!alert) throw new Error('no alert');
    await expect(
      prisma.stockAlert.update({ where: { id: alert.id }, data: { resolvedAt: new Date() } }),
    ).rejects.toThrow(/stock_alerts_/);
  });
});
