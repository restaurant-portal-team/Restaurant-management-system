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
 * - afterAll deletes ONLY the rows it created. inventory_movements is append-only for restaurant_app (Gate E1), so the
 *   one ingredient with an INITIAL_STOCK movement cannot be deleted: it is left ARCHIVED (1 ingredient + 1 movement per
 *   run). The human may recreate restaurant_test at any time.
 */
import { randomBytes } from 'node:crypto';
import { ConflictException, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { IngredientsService } from '../../src/ingredients/ingredients.service.js';
import { MAX_INGREDIENTS } from '../../src/ingredients/ingredients.types.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { connectIsolated } from './isolated-db.ts';

const RUN = `zz-f07-${randomBytes(4).toString('hex')}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('F07 ingredients (restaurant_app @ restaurant_test, committed throw-away rows)', () => {
  let prisma: PrismaClient;
  let service: IngredientsService;
  let owner: AuthenticatedStaff;
  const keep: string[] = [];
  const created: string[] = [];
  const menu: { categoryId?: string; itemId?: string } = {};

  const track = (id: string) => {
    created.push(id);
    return id;
  };

  beforeAll(async () => {
    prisma = await connectIsolated();
    service = new IngredientsService(prisma as unknown as PrismaService);
    const total = await prisma.ingredient.count();
    if (total > MAX_INGREDIENTS - 50)
      throw new Error('Refusing to run: not enough capacity below the 1000-ingredient limit.');
    const user = await prisma.user.findFirst({ select: { id: true }, orderBy: { createdAt: 'asc' } });
    if (!user) throw new Error('Refusing to run: restaurant_test has no user to use as movement actor.');
    owner = { id: user.id, fullName: 'F07', email: 'f07@example.test', role: 'OWNER', sessionId: 'n/a' };
  }, 60_000);

  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterAll(async () => {
    if (menu.itemId) {
      await prisma.recipeIngredient.deleteMany({ where: { menuItemId: menu.itemId } });
      await prisma.menuItem.deleteMany({ where: { id: menu.itemId } });
    }
    if (menu.categoryId) await prisma.menuCategory.deleteMany({ where: { id: menu.categoryId } });
    const removable = created.filter((id) => !keep.includes(id));
    if (removable.length > 0) {
      await prisma.ingredient.deleteMany({ where: { id: { in: removable }, name: { startsWith: RUN } } });
    }
    for (const id of keep) await prisma.ingredient.update({ where: { id }, data: { isArchived: true } });
    const leftover = await prisma.ingredient.count({ where: { name: { startsWith: RUN }, id: { notIn: keep } } });
    await prisma.$disconnect();
    expect(leftover).toBe(0);
  }, 180_000);

  it('creates the ingredient and its INITIAL_STOCK movement atomically with exact decimals', async () => {
    const view = await service.create(
      { name: `${RUN} cheese`, unit: 'G', initialStock: '1500.125', minimumStock: '200' },
      owner,
    );
    track(view.id);
    keep.push(view.id);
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
    const lockedId = keep[0] ?? '';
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
    for (let i = 0; i < toCreate; i += 1) {
      const view = await service.create({ name: `${RUN} fill ${String(i)}`, unit: 'PCS', minimumStock: '0' }, owner);
      track(view.id);
      if (i % 2 === 0) await service.update(view.id, { isArchived: true }, owner);
    }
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
