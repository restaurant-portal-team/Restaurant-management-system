/**
 * F09 live verification on the ISOLATED database restaurant_test (never restaurant_dev). Run ONLY after separate human
 * approval (Gate 2). F09 needs no migration.
 *
 * Data safety: connectIsolated() refuses anything but restaurant_app @ restaurant_test. Every row this suite creates
 * uses the per-run prefix "zz-f09-<run id>" and is DELETED in afterAll (menu rows, recipe links and the helper
 * ingredient have no movements; restaurant_app currently holds DELETE on these tables - pending task S-F09-1).
 */
import { randomBytes } from 'node:crypto';
import { ConflictException, Logger } from '@nestjs/common';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { MenuService } from '../../src/menu/menu.service.js';
import { MAX_CATEGORIES } from '../../src/menu/menu.types.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { connectIsolated } from './isolated-db.ts';

const RUN = `zz-f09-${randomBytes(4).toString('hex')}`;

describe('F09 menu (restaurant_app @ restaurant_test, committed throw-away rows)', () => {
  let prisma: PrismaClient;
  let service: MenuService;
  let owner: AuthenticatedStaff;
  let ingredientId: string | undefined;

  const statusOf = (results: PromiseSettledResult<unknown>[]) => ({
    ok: results.filter((r) => r.status === 'fulfilled').length,
    conflicts: results.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictException).length,
  });

  beforeAll(async () => {
    prisma = await connectIsolated();
    service = new MenuService(prisma as unknown as PrismaService);
    const user = await prisma.user.findFirst({ select: { id: true, fullName: true }, orderBy: { createdAt: 'asc' } });
    if (!user) throw new Error('Refusing to run: restaurant_test has no user to use as actor.');
    owner = { id: user.id, fullName: user.fullName, email: 'f09@example.test', role: 'OWNER', sessionId: 'n/a' };
    if ((await prisma.menuCategory.count()) > MAX_CATEGORIES - 6) {
      throw new Error('Refusing to run: restaurant_test has too many menu categories for this suite.');
    }
  }, 60_000);

  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterAll(async () => {
    const items = await prisma.menuItem.findMany({ where: { name: { startsWith: RUN } }, select: { id: true } });
    await prisma.recipeIngredient.deleteMany({ where: { menuItemId: { in: items.map((i) => i.id) } } });
    await prisma.menuItem.deleteMany({ where: { name: { startsWith: RUN } } });
    await prisma.menuCategory.deleteMany({ where: { name: { startsWith: RUN } } });
    if (ingredientId) await prisma.ingredient.deleteMany({ where: { id: ingredientId, name: { startsWith: RUN } } });
    await prisma.$disconnect();
  }, 60_000);

  it('creates a category and a draft dish with exact price and Unicode names accepted by the real CHECKs', async () => {
    const category = await service.createCategory({ name: `${RUN} Désserts میٹھا` }, owner);
    const item = await service.createItem(
      { name: `${RUN} Kheer`, categoryId: category.id, price: '350.5', description: 'Line 1\nLine 2' },
      owner,
    );
    expect(item).toMatchObject({ price: '350.50', status: 'draft', isAvailable: false, description: 'Line 1\nLine 2' });
    const row = await prisma.menuItem.findUniqueOrThrow({ where: { id: item.id }, select: { price: true } });
    expect(row.price.toFixed(2)).toBe('350.50');
  });

  it('6 concurrent creates of the same category name -> exactly 1 success + 5 x 409 (real unique index)', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        service.createCategory({ name: `${RUN} Race${i % 2 === 0 ? '' : ' '}` }, owner),
      ),
    );
    expect(statusOf(results)).toEqual({ ok: 1, conflicts: 5 });
  });

  it('6 concurrent creates of the same dish in one category -> exactly 1 success + 5 x 409', async () => {
    const category = await service.createCategory({ name: `${RUN} Mains` }, owner);
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        service.createItem({ name: `${RUN} Biryani`, categoryId: category.id, price: '800' }, owner),
      ),
    );
    expect(statusOf(results)).toEqual({ ok: 1, conflicts: 5 });
  });

  it('D1 on real data: no recipe -> 409; with a recipe the dish goes on the public menu; archive takes it off', async () => {
    const category = await service.createCategory({ name: `${RUN} Pizza` }, owner);
    const item = await service.createItem({ name: `${RUN} Tikka`, categoryId: category.id, price: '1200' }, owner);
    await expect(service.updateItem(item.id, { isAvailable: true }, owner)).rejects.toThrow(ConflictException);

    const ingredient = await prisma.ingredient.create({
      data: { name: `${RUN} cheese`, nameKey: `${RUN} cheese`, unit: 'G', stockQuantity: '0', minimumStock: '0' },
      select: { id: true },
    });
    ingredientId = ingredient.id;
    await prisma.recipeIngredient.create({
      data: { menuItemId: item.id, ingredientId: ingredient.id, quantityPerDish: '150' },
    });
    expect(await service.updateItem(item.id, { isAvailable: true }, owner)).toMatchObject({ status: 'available' });

    const visible = (await service.publicMenu()).find((c) => c.id === category.id);
    expect(visible).toEqual({
      id: category.id,
      name: `${RUN} Pizza`,
      items: [{ id: item.id, name: `${RUN} Tikka`, description: null, price: '1200.00', imageUrl: null }],
    });

    await service.updateCategory(category.id, { isActive: false }, owner);
    expect((await service.publicMenu()).some((c) => c.id === category.id)).toBe(false);
    await service.updateCategory(category.id, { isActive: true }, owner);

    expect(await service.updateItem(item.id, { isArchived: true }, owner)).toMatchObject({
      isArchived: true,
      isAvailable: false,
    });
    expect((await service.publicMenu()).some((c) => c.id === category.id)).toBe(false);
  });

  it('concurrent archive and publish never leave a dish archived AND available (row lock)', async () => {
    const category = await service.createCategory({ name: `${RUN} Race dish` }, owner);
    const item = await service.createItem({ name: `${RUN} Karahi`, categoryId: category.id, price: '1500' }, owner);
    if (!ingredientId) throw new Error('helper ingredient missing');
    await prisma.recipeIngredient.create({ data: { menuItemId: item.id, ingredientId, quantityPerDish: '1' } });
    for (let round = 0; round < 5; round += 1) {
      await prisma.menuItem.update({ where: { id: item.id }, data: { isArchived: false, isAvailable: false } });
      await Promise.allSettled([
        service.updateItem(item.id, { isAvailable: true }, owner),
        service.updateItem(item.id, { isArchived: true }, owner),
      ]);
      const row = await prisma.menuItem.findUniqueOrThrow({ where: { id: item.id } });
      expect(row.isArchived && row.isAvailable).toBe(false);
    }
  });

  it('the 50-category limit holds under 5 concurrent creates', async () => {
    const existing = await prisma.menuCategory.count();
    const fillers = MAX_CATEGORIES - 2 - existing;
    for (let i = 0; i < fillers; i += 1) {
      await prisma.menuCategory.create({ data: { name: `${RUN} filler ${i}`, nameKey: `${RUN} filler ${i}` } });
    }
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => service.createCategory({ name: `${RUN} limit ${i}` }, owner)),
    );
    expect(statusOf(results)).toEqual({ ok: 2, conflicts: 3 });
    expect(await prisma.menuCategory.count()).toBe(MAX_CATEGORIES);
    await prisma.menuCategory.deleteMany({ where: { name: { startsWith: `${RUN} filler` } } });
    await prisma.menuCategory.deleteMany({ where: { name: { startsWith: `${RUN} limit` } } });
  });

  it('database CHECKs backstop the application rules (name key, non-negative price)', async () => {
    const category = await prisma.menuCategory.findFirstOrThrow({ where: { name: { startsWith: RUN } } });
    await expect(
      prisma.menuCategory.create({ data: { name: `${RUN} Check`, nameKey: 'WRONG KEY' } }),
    ).rejects.toThrow();
    await expect(
      prisma.menuItem.create({
        data: { categoryId: category.id, name: `${RUN} Neg`, nameKey: `${RUN} neg`, price: '-1' },
      }),
    ).rejects.toThrow();
  });
});
