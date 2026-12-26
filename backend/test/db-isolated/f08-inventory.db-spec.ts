/**
 * F08 live verification on the ISOLATED database restaurant_test (never restaurant_dev). Run ONLY after separate human
 * approval AND after the F08 migration has been applied there through the approved guarded procedure.
 *
 * Data safety: connectIsolated() refuses anything but restaurant_app @ restaurant_test. Every row this suite creates
 * uses the per-run prefix "zz-f08-<run id>". inventory_movements is append-only for restaurant_app (Gate E1), so the
 * test ingredients that received movements cannot be deleted: they are left ARCHIVED together with their movements.
 * Cleanup (F17 integration, Gate 3): ownership of every tracked id is checked first, archiving goes through
 * IngredientsService (so an F17 alert, if one ever exists, is resolved), and afterAll fails visibly if a run ingredient
 * stays active, keeps an open alert or was not tracked. The client is always disconnected.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { ConflictException, Logger } from '@nestjs/common';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { IngredientsService } from '../../src/ingredients/ingredients.service.js';
import { InventoryService } from '../../src/inventory/inventory.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import {
  archiveThroughService,
  assertNoUntrackedRunIngredients,
  assertRetainedArchivedWithoutOpenAlerts,
  type CleanupStep,
  connectIsolated,
  type OwnedIngredient,
  ownedIngredients,
  runCleanup,
} from './isolated-db.ts';

const RUN = `zz-f08-${randomBytes(4).toString('hex')}`;

describe('F08 inventory (restaurant_app @ restaurant_test, committed throw-away rows)', () => {
  let prisma: PrismaClient;
  /** Set only once a client really exists, so afterAll can tell a partial beforeAll apart. */
  let connected: PrismaClient | undefined;
  let service: InventoryService;
  let ingredients: IngredientsService;
  let owner: AuthenticatedStaff;
  const created: string[] = [];

  async function ingredient(name: string, stock = '0', unit: 'G' | 'PCS' = 'G'): Promise<string> {
    const row = await prisma.ingredient.create({
      data: { name: `${RUN} ${name}`, nameKey: `${RUN} ${name}`, unit, stockQuantity: stock, minimumStock: '0' },
      select: { id: true },
    });
    created.push(row.id);
    return row.id;
  }
  const stockIn = (ingredientId: string, quantity: string, expectedStock: string, expectedStockVersion: string) => ({
    ingredientId,
    type: 'STOCK_IN' as const,
    quantity,
    expectedStock,
    expectedStockVersion,
  });

  beforeAll(async () => {
    prisma = await connectIsolated();
    connected = prisma;
    service = new InventoryService(prisma as unknown as PrismaService);
    ingredients = new IngredientsService(prisma as unknown as PrismaService);
    const user = await prisma.user.findFirst({ select: { id: true, fullName: true }, orderBy: { createdAt: 'asc' } });
    if (!user) throw new Error('Refusing to run: restaurant_test has no user to use as movement actor.');
    owner = { id: user.id, fullName: user.fullName, email: 'f08@example.test', role: 'OWNER', sessionId: 'n/a' };
  }, 60_000);

  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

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
              run: () => archiveThroughService(ingredients, owned, owner),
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
    await runCleanup('F08', connected, steps);
  }, 60_000);

  it('applies a stock-in atomically: stock, stock_version + 1 and one movement with key + hash', async () => {
    const id = await ingredient('flour', '0.100');
    const key = randomUUID();
    const result = await service.adjust(stockIn(id, '0.2', '0.1', '0'), key, owner);
    expect(result.ingredient).toMatchObject({ stockQuantity: '0.300', stockVersion: '1' });
    const rows = await prisma.inventoryMovement.findMany({ where: { ingredientId: id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'STOCK_IN', idempotencyKey: key, actorId: owner.id });
    expect(rows[0]?.requestHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('same key in parallel: exactly one movement; the others replay', async () => {
    const id = await ingredient('sugar', '10');
    const key = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 6 }, () => service.adjust(stockIn(id, '5', '10', '0'), key, owner)),
    );
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await prisma.inventoryMovement.count({ where: { ingredientId: id } })).toBe(1);
    const row = await prisma.ingredient.findUnique({
      where: { id },
      select: { stockQuantity: true, stockVersion: true },
    });
    expect(row?.stockQuantity.toFixed(3)).toBe('15.000');
    expect(row?.stockVersion).toBe(1n);
  });

  it('same key on two ingredients in parallel: one succeeds, the other gets 409 (unique index)', async () => {
    const a = await ingredient('rice', '10');
    const b = await ingredient('salt', '10');
    const key = randomUUID();
    const results = await Promise.allSettled([
      service.adjust(stockIn(a, '1', '10', '0'), key, owner),
      service.adjust(stockIn(b, '1', '10', '0'), key, owner),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictException)).toHaveLength(1);
    expect(await prisma.inventoryMovement.count({ where: { idempotencyKey: key } })).toBe(1);
  });

  it('ABA: a stale correction is rejected after +x/-x returned the stock to the same value', async () => {
    const id = await ingredient('oil', '500');
    await service.adjust(stockIn(id, '100', '500', '0'), randomUUID(), owner);
    await service.adjust(
      {
        ingredientId: id,
        type: 'WASTE',
        quantity: '100',
        reason: 'test',
        expectedStock: '600',
        expectedStockVersion: '1',
      },
      randomUUID(),
      owner,
    );
    await expect(
      service.adjust(
        {
          ingredientId: id,
          type: 'ADJUSTMENT',
          countedStock: '480',
          reason: 'recount',
          expectedStock: '500',
          expectedStockVersion: '0',
        },
        randomUUID(),
        owner,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('parallel waste never drives stock negative (CAS + row lock)', async () => {
    const id = await ingredient('eggs', '10', 'PCS');
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        service.adjust(
          {
            ingredientId: id,
            type: 'WASTE',
            quantity: '4',
            reason: 'broken',
            expectedStock: '10',
            expectedStockVersion: '0',
          },
          randomUUID(),
          owner,
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const row = await prisma.ingredient.findUnique({ where: { id }, select: { stockQuantity: true } });
    expect(row?.stockQuantity.toFixed(3)).toBe('6.000');
  });

  it('rolls back stock and version when the movement insert fails (real FK violation on the actor)', async () => {
    const id = await ingredient('basil', '5');
    const ghost = { ...owner, id: '00000000-0000-7000-8000-000000000000' };
    await expect(service.adjust(stockIn(id, '1', '5', '0'), randomUUID(), ghost)).rejects.toThrow();
    const row = await prisma.ingredient.findUnique({
      where: { id },
      select: { stockQuantity: true, stockVersion: true },
    });
    expect(row?.stockQuantity.toFixed(3)).toBe('5.000');
    expect(row?.stockVersion).toBe(0n);
  });

  it('append-only and CHECK backstops hold on real PostgreSQL', async () => {
    const id = await ingredient('pepper', '1');
    const result = await service.adjust(stockIn(id, '1', '1', '0'), randomUUID(), owner);
    await expect(
      prisma.$executeRaw`UPDATE inventory_movements SET reason = 'x' WHERE id = ${result.movement.id}::uuid`,
    ).rejects.toThrow();
    await expect(
      prisma.$executeRaw`DELETE FROM inventory_movements WHERE id = ${result.movement.id}::uuid`,
    ).rejects.toThrow();
    await expect(
      prisma.$executeRaw`UPDATE ingredients SET stock_version = -1 WHERE id = ${id}::uuid`,
    ).rejects.toThrow();
  });

  it('history pages are ordered by (created_at, id) DESC with no duplicates', async () => {
    const id = await ingredient('thyme', '0');
    let stock = 0;
    for (let i = 0; i < 5; i += 1) {
      await service.adjust(stockIn(id, '1', String(stock), String(i)), randomUUID(), owner);
      stock += 1;
    }
    const first = await service.history({ ingredientId: id, limit: '2' });
    const second = await service.history({ ingredientId: id, limit: '2', cursor: first.nextCursor ?? '' });
    const third = await service.history({ ingredientId: id, limit: '2', cursor: second.nextCursor ?? '' });
    const balances = [...first.movements, ...second.movements, ...third.movements].map((m) => m.balanceAfter);
    expect(balances).toEqual(['5.000', '4.000', '3.000', '2.000', '1.000']);
    expect(third.nextCursor).toBeNull();
  });
});
