/**
 * F07 live verification on the ISOLATED database restaurant_test (never restaurant_dev). Run ONLY after separate human
 * approval (npm run test:db:isolated).
 *
 * The real IngredientsService runs against real PostgreSQL: unique name_key index, CHECK constraints, advisory lock,
 * SELECT ... FOR UPDATE, lock_timeout and transaction rollback are exercised for real.
 *
 * Data safety:
 * - Refuses to run unless connected as restaurant_app to restaurant_test (connectIsolated) and unless there is
 *   capacity below the 1000-ingredient limit.
 * - Every name it creates starts with a per-run prefix "zz-f07-<run id>"; it never reads or changes other rows except
 *   the read-only count and one existing user id (order/movement actor, never modified).
 * - afterAll deletes ONLY the rows it created and tracked by exact id, after checking their ownership.
 *   inventory_movements is append-only for restaurant_app (Gate E1), and since F17 so are stock_alerts and
 *   notification_outbox (FK RESTRICT, no DELETE): every ingredient with a movement or an alert is kept and ARCHIVED
 *   through IngredientsService (which resolves its alert). Per run that is 9 ingredients (cheese with its INITIAL_STOCK
 *   movement; Café Crème, same, oil, basil, sugar and the 3 burst rows with their alerts; basil also leaves 1 outbox
 *   event).
 * - The capacity fill (F17 integration, Gate 3) is inserted directly as HEALTHY rows (stock 1, minimum 0, every second
 *   one archived, no movement): no alert, no outbox event, fully deleted afterwards. The limit itself is still tested
 *   only through 10 concurrent IngredientsService.create calls.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { ConflictException, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { IngredientsService } from '../../src/ingredients/ingredients.service.js';
import { MAX_INGREDIENTS } from '../../src/ingredients/ingredients.types.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import {
  archiveThroughService,
  assertIngredientCapacity,
  assertNoUntrackedRunIngredients,
  assertRetainedArchivedWithoutOpenAlerts,
  type CleanupStep,
  connectIsolated,
  deleteDependencyFree,
  type OwnedIngredient,
  ownedIngredients,
  runCleanup,
} from './isolated-db.ts';

const RUN = `zz-f07-${randomBytes(4).toString('hex')}`;
const FILL_CHUNK = 250;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('F07 ingredients (restaurant_app @ restaurant_test, committed throw-away rows)', () => {
  let prisma: PrismaClient;
  /** Set only once a client really exists, so afterAll can tell a partial beforeAll apart. */
  let connected: PrismaClient | undefined;
  let service: IngredientsService;
  let owner: AuthenticatedStaff;
  let cheeseId = '';
  const created: string[] = [];
  const fillIds: string[] = [];
  const menu: { categoryId?: string; itemId?: string } = {};

  const track = (id: string) => {
    created.push(id);
    return id;
  };

  beforeAll(async () => {
    prisma = await connectIsolated();
    connected = prisma;
    service = new IngredientsService(prisma as unknown as PrismaService);
    await assertIngredientCapacity(prisma, 50, 'F07');
    const user = await prisma.user.findFirst({ select: { id: true }, orderBy: { createdAt: 'asc' } });
    if (!user) throw new Error('Refusing to run: restaurant_test has no user to use as movement actor.');
    owner = { id: user.id, fullName: 'F07', email: 'f07@example.test', role: 'OWNER', sessionId: 'n/a' };
  }, 60_000);

  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterAll(async () => {
    let owned: OwnedIngredient[] = [];
    const steps: CleanupStep[] =
      connected === undefined
        ? []
        : [
            {
              name: 'menu ownership',
              run: async () => {
                const item = menu.itemId
                  ? await prisma.menuItem.findUnique({ where: { id: menu.itemId }, select: { name: true } })
                  : null;
                const category = menu.categoryId
                  ? await prisma.menuCategory.findUnique({ where: { id: menu.categoryId }, select: { name: true } })
                  : null;
                const foreignItem = item !== null && !item.name.startsWith(`${RUN} `);
                const foreignCategory = category !== null && !category.name.startsWith(`${RUN} `);
                if (foreignItem || foreignCategory) {
                  throw new Error('Refusing to clean up: tracked menu rows are not owned by this run.');
                }
              },
            },
            {
              name: 'recipe links',
              after: ['menu ownership'],
              run: async () => {
                if (menu.itemId) await prisma.recipeIngredient.deleteMany({ where: { menuItemId: menu.itemId } });
              },
            },
            {
              name: 'menu item',
              after: ['recipe links'],
              run: async () => {
                if (menu.itemId) {
                  await prisma.menuItem.deleteMany({ where: { id: menu.itemId, name: { startsWith: `${RUN} ` } } });
                }
              },
            },
            {
              name: 'menu category',
              after: ['menu item'],
              run: async () => {
                if (menu.categoryId) {
                  await prisma.menuCategory.deleteMany({
                    where: { id: menu.categoryId, name: { startsWith: `${RUN} ` } },
                  });
                }
              },
            },
            {
              name: 'ingredient ownership',
              run: async () => {
                owned = await ownedIngredients(prisma, created, RUN);
              },
            },
            {
              name: 'delete dependency-free ingredients',
              after: ['ingredient ownership'],
              run: () => deleteDependencyFree(prisma, owned, RUN),
            },
            {
              name: 'archive retained ingredients',
              after: ['ingredient ownership'],
              run: () =>
                archiveThroughService(
                  service,
                  owned.filter((row) => !row.dependencyFree),
                  owner,
                ),
            },
            {
              name: 'verify cleanup',
              after: ['delete dependency-free ingredients', 'archive retained ingredients'],
              run: async () => {
                // The healthy capacity fill leaves no residue at all.
                expect(await prisma.ingredient.count({ where: { id: { in: fillIds } } })).toBe(0);
                await assertNoUntrackedRunIngredients(prisma, RUN, created);
                await assertRetainedArchivedWithoutOpenAlerts(prisma, created);
              },
            },
          ];
    await runCleanup('F07', connected, steps);
  }, 180_000);

  it('creates the ingredient and its INITIAL_STOCK movement atomically with exact decimals', async () => {
    const view = await service.create(
      { name: `${RUN} cheese`, unit: 'G', initialStock: '1500.125', minimumStock: '200' },
      owner,
    );
    track(view.id);
    cheeseId = view.id;
    expect(view).toMatchObject({
      stockQuantity: '1500.125',
      minimumStock: '200.000',
      stockStatus: 'HEALTHY',
      unitLocked: true,
    });
    const movements = await prisma.inventoryMovement.findMany({ where: { ingredientId: view.id } });
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({ type: 'INITIAL_STOCK', actorId: owner.id, orderId: null, unitCost: null });
    expect(movements[0]?.quantityDelta.toFixed(3)).toBe('1500.125');
    expect(movements[0]?.balanceAfter.toFixed(3)).toBe('1500.125');
  });

  it('rolls back the ingredient when the movement insert fails (real FK violation)', async () => {
    const ghost: AuthenticatedStaff = { ...owner, id: '00000000-0000-7000-8000-000000000000' };
    await expect(
      service.create({ name: `${RUN} ghost`, unit: 'G', initialStock: '5', minimumStock: '0' }, ghost),
    ).rejects.toThrow();
    expect(await prisma.ingredient.count({ where: { name: `${RUN} ghost` } })).toBe(0);
  });

  it('rejects duplicate names (case, spacing, NFC) via the real unique index, also under concurrency', async () => {
    const first = await service.create({ name: `${RUN} Café Crème`, unit: 'ML', minimumStock: '0' }, owner);
    track(first.id);
    for (const name of [`${RUN} café crème`, `  ${RUN.toUpperCase()}   CAFÉ CRÈME `, `${RUN} Café Crème`]) {
      await expect(service.create({ name, unit: 'ML', minimumStock: '0' }, owner)).rejects.toBeInstanceOf(
        ConflictException,
      );
    }
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => service.create({ name: `${RUN} same`, unit: 'G', minimumStock: '0' }, owner)),
    );
    for (const r of results) if (r.status === 'fulfilled') track(r.value.id);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictException)).toHaveLength(5);
  });

  it('unit change: allowed only when unused; locked by stock/INITIAL_STOCK movement', async () => {
    const free = await service.create({ name: `${RUN} oil`, unit: 'G', minimumStock: '2' }, owner);
    track(free.id);
    expect((await service.update(free.id, { unit: 'ML' }, owner)).unit).toBe('ML');
    const lockedId = cheeseId;
    await expect(service.update(lockedId, { unit: 'ML' }, owner)).rejects.toBeInstanceOf(ConflictException);
    expect((await service.update(lockedId, { unit: 'G' }, owner)).unit).toBe('G');
  });

  it('archive is refused while the ingredient is in a recipe; unarchive works', async () => {
    const basil = await service.create({ name: `${RUN} basil`, unit: 'G', minimumStock: '0' }, owner);
    track(basil.id);
    const category = await prisma.menuCategory.create({
      data: { name: `${RUN} mains`, nameKey: `${RUN} mains` },
      select: { id: true },
    });
    menu.categoryId = category.id;
    const item = await prisma.menuItem.create({
      data: { categoryId: category.id, name: `${RUN} pizza`, nameKey: `${RUN} pizza`, price: '10.00' },
      select: { id: true },
    });
    menu.itemId = item.id;
    await prisma.recipeIngredient.create({
      data: { menuItemId: item.id, ingredientId: basil.id, quantityPerDish: '5' },
    });
    await expect(service.update(basil.id, { isArchived: true }, owner)).rejects.toBeInstanceOf(ConflictException);
    await prisma.recipeIngredient.deleteMany({ where: { menuItemId: item.id } });
    expect((await service.update(basil.id, { isArchived: true }, owner)).isArchived).toBe(true);
    expect((await service.update(basil.id, { isArchived: false }, owner)).isArchived).toBe(false);
  });

  it('row lock: an update waiting longer than lock_timeout gets 503 and changes nothing', async () => {
    const target = await service.create({ name: `${RUN} sugar`, unit: 'G', minimumStock: '1' }, owner);
    track(target.id);
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM ingredients WHERE id = ${target.id}::uuid FOR UPDATE`;
        await sleep(4_500);
      },
      { timeout: 15_000 },
    );
    await sleep(300);
    await expect(service.update(target.id, { minimumStock: '9' }, owner)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await holder;
    const row = await prisma.ingredient.findUnique({ where: { id: target.id }, select: { minimumStock: true } });
    expect(row?.minimumStock.toFixed(3)).toBe('1.000');
  }, 30_000);

  it('the 1000-ingredient limit (archived included) holds under concurrent creation', async () => {
    const room = 3;
    const toCreate = MAX_INGREDIENTS - (await prisma.ingredient.count()) - room;
    expect(toCreate).toBeGreaterThan(0);
    // Fill fixtures only bring the table to MAX - 3 (they are not what is under test): HEALTHY rows (stock 1 > 0 and
    // >= minimum 0) without a movement, so no alert or outbox event can exist and cleanup can delete them. Every
    // second one is archived, so the service's count must include archived rows for the burst below to stop at 3.
    // Ids are generated and tracked BEFORE the insert, so cleanup knows them even if an insert fails.
    const fill = Array.from({ length: toCreate }, (_, i) => {
      const name = `${RUN} fill ${String(i)}`;
      return {
        id: randomUUID(),
        name,
        nameKey: name,
        unit: 'PCS' as const,
        stockQuantity: '1',
        minimumStock: '0',
        isArchived: i % 2 === 0,
      };
    });
    for (const row of fill) fillIds.push(track(row.id));
    for (let i = 0; i < fill.length; i += FILL_CHUNK) {
      const chunk = fill.slice(i, i + FILL_CHUNK);
      expect((await prisma.ingredient.createMany({ data: chunk })).count).toBe(chunk.length);
    }
    expect(await prisma.ingredient.count({ where: { id: { in: fillIds }, isArchived: true } })).toBe(
      Math.ceil(toCreate / 2),
    );
    expect(await prisma.stockAlert.count({ where: { ingredientId: { in: fillIds } } })).toBe(0);
    expect(await prisma.notificationOutbox.count({ where: { alert: { ingredientId: { in: fillIds } } } })).toBe(0);
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        service.create({ name: `${RUN} burst ${String(i)}`, unit: 'G', minimumStock: '0' }, owner),
      ),
    );
    for (const r of results) if (r.status === 'fulfilled') track(r.value.id);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(room);
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictException)).toHaveLength(
      10 - room,
    );
    expect(await prisma.ingredient.count()).toBe(MAX_INGREDIENTS);
  }, 300_000);
});
