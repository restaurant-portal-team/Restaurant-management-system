/**
 * F10 live verification on the ISOLATED database restaurant_test (never restaurant_dev). Run ONLY after separate human
 * approval (Gate 2). F10 needs no migration.
 *
 * Data safety: connectIsolated() refuses anything but restaurant_app @ restaurant_test. Every row this suite creates
 * uses the per-run prefix "zz-f10-<run id>" and is DELETED in afterAll. The helper ingredients are created with zero
 * stock directly (no inventory movements), so they can be deleted; restaurant_app holds DELETE on these tables
 * (recipe_ingredients needs it for the F10 replace; S-F09-1 / S-F07-1 cover the others).
 */
import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { IngredientsService } from '../../src/ingredients/ingredients.service.js';
import { MenuService } from '../../src/menu/menu.service.js';
import { MAX_CATEGORIES } from '../../src/menu/menu.types.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { RecipesService } from '../../src/recipes/recipes.service.js';
import { connectIsolated } from './isolated-db.ts';

const RUN = `zz-f10-${randomBytes(4).toString('hex')}`;

describe('F10 recipes (restaurant_app @ restaurant_test, committed throw-away rows)', () => {
  let prisma: PrismaClient;
  let recipes: RecipesService;
  let menu: MenuService;
  let ingredients: IngredientsService;
  let owner: AuthenticatedStaff;
  let categoryId: string;
  const ing: Record<'cheese' | 'flour' | 'eggs' | 'sauce', string> = { cheese: '', flour: '', eggs: '', sauce: '' };

  async function dish(label: string): Promise<string> {
    return (await menu.createItem({ name: `${RUN} ${label}`, categoryId, price: '1000' }, owner)).id;
  }
  const linesOf = async (menuItemId: string) =>
    (await prisma.recipeIngredient.findMany({ where: { menuItemId }, select: { ingredientId: true } }))
      .map((r) => r.ingredientId)
      .sort();

  beforeAll(async () => {
    prisma = await connectIsolated();
    const db = prisma as unknown as PrismaService;
    recipes = new RecipesService(db);
    menu = new MenuService(db);
    ingredients = new IngredientsService(db);
    const user = await prisma.user.findFirst({ select: { id: true, fullName: true }, orderBy: { createdAt: 'asc' } });
    if (!user) throw new Error('Refusing to run: restaurant_test has no user to use as actor.');
    owner = { id: user.id, fullName: user.fullName, email: 'f10@example.test', role: 'OWNER', sessionId: 'n/a' };
    if ((await prisma.menuCategory.count()) >= MAX_CATEGORIES) {
      throw new Error('Refusing to run: restaurant_test has no room for a menu category.');
    }
    categoryId = (await menu.createCategory({ name: `${RUN} Recipes` }, owner)).id;
    for (const [key, unit] of [
      ['cheese', 'G'],
      ['flour', 'G'],
      ['eggs', 'PCS'],
      ['sauce', 'ML'],
    ] as const) {
      const name = `${RUN} ${key}`;
      ing[key] = (
        await prisma.ingredient.create({
          data: { name, nameKey: name, unit, stockQuantity: '0', minimumStock: '0' },
          select: { id: true },
        })
      ).id;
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
    await prisma.ingredient.deleteMany({ where: { name: { startsWith: RUN } } });
    await prisma.$disconnect();
  }, 60_000);

  it('saves exact quantities (G and PCS), returns them canonically, and keeps them out of the public menu', async () => {
    const id = await dish('Tikka');
    const result = await recipes.replaceRecipe(
      id,
      {
        lines: [
          { ingredientId: ing.flour, quantityPerDish: '250' },
          { ingredientId: ing.cheese, quantityPerDish: '0.001' },
          { ingredientId: ing.eggs, quantityPerDish: '2' },
        ],
      },
      owner,
    );
    expect(result.recipe.lines.map((l) => [l.unit, l.quantityPerDish])).toEqual([
      ['G', '0.001'],
      ['PCS', '2.000'],
      ['G', '250.000'],
    ]);
    const stored = await prisma.recipeIngredient.findUniqueOrThrow({
      where: { menuItemId_ingredientId: { menuItemId: id, ingredientId: ing.cheese } },
      select: { quantityPerDish: true },
    });
    expect(stored.quantityPerDish.toFixed(3)).toBe('0.001');
    await expect(recipes.getRecipe(id)).resolves.toEqual(result.recipe);

    expect(await menu.updateItem(id, { isAvailable: true }, owner)).toMatchObject({ status: 'available' });
    const text = JSON.stringify(await menu.publicMenu());
    expect(text).toContain(`${RUN} Tikka`);
    expect(text).not.toMatch(/cheese|flour|eggs|quantity|ingredient/i);
  });

  it('a failing save (fractional PCS) rolls back and keeps the previous recipe', async () => {
    const id = await dish('Rollback');
    await recipes.replaceRecipe(id, { lines: [{ ingredientId: ing.cheese, quantityPerDish: '10' }] }, owner);
    await expect(
      recipes.replaceRecipe(
        id,
        {
          lines: [
            { ingredientId: ing.flour, quantityPerDish: '5' },
            { ingredientId: ing.eggs, quantityPerDish: '1.5' },
          ],
        },
        owner,
      ),
    ).rejects.toThrow(BadRequestException);
    expect(await linesOf(id)).toEqual([ing.cheese]);
  });

  it('D5: 6 concurrent saves leave exactly one complete submitted recipe (never a mix)', async () => {
    const id = await dish('Concurrent');
    const sets = [
      [ing.cheese],
      [ing.flour, ing.eggs],
      [ing.sauce],
      [ing.cheese, ing.flour, ing.sauce],
      [ing.eggs],
      [ing.flour],
    ];
    const results = await Promise.allSettled(
      sets.map((set) =>
        recipes.replaceRecipe(
          id,
          { lines: set.map((ingredientId) => ({ ingredientId, quantityPerDish: '1' })) },
          owner,
        ),
      ),
    );
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    const final = await linesOf(id);
    expect(sets.map((s) => [...s].sort()).some((s) => JSON.stringify(s) === JSON.stringify(final))).toBe(true);
  });

  it('recipe save vs F07 ingredient archive (5 rounds): an archived ingredient never ends up in a recipe', async () => {
    const id = await dish('Archive race');
    for (let round = 0; round < 5; round += 1) {
      await prisma.recipeIngredient.deleteMany({ where: { menuItemId: id } });
      await prisma.ingredient.update({ where: { id: ing.sauce }, data: { isArchived: false } });
      const [save, archive] = await Promise.allSettled([
        recipes.replaceRecipe(id, { lines: [{ ingredientId: ing.sauce, quantityPerDish: '30' }] }, owner),
        ingredients.update(ing.sauce, { isArchived: true }, owner),
      ]);
      const row = await prisma.ingredient.findUniqueOrThrow({ where: { id: ing.sauce }, select: { isArchived: true } });
      const inRecipe = (await linesOf(id)).includes(ing.sauce);
      expect(row.isArchived && inRecipe).toBe(false);
      // Exactly one side wins; the loser gets a 409.
      expect([save.status, archive.status].sort()).toEqual(['fulfilled', 'rejected']);
      const loser = save.status === 'rejected' ? save : archive;
      expect((loser as PromiseRejectedResult).reason).toBeInstanceOf(ConflictException);
    }
    await prisma.recipeIngredient.deleteMany({ where: { menuItemId: id } });
    await prisma.ingredient.update({ where: { id: ing.sauce }, data: { isArchived: false } });
  });

  it('D3 vs F09 publish (5 rounds): a dish is never available with an empty recipe', async () => {
    const id = await dish('Publish race');
    for (let round = 0; round < 5; round += 1) {
      await recipes.replaceRecipe(id, { lines: [{ ingredientId: ing.flour, quantityPerDish: '1' }] }, owner);
      await prisma.menuItem.update({ where: { id }, data: { isAvailable: false } });
      await Promise.allSettled([
        menu.updateItem(id, { isAvailable: true }, owner),
        recipes.replaceRecipe(id, { lines: [] }, owner),
      ]);
      const row = await prisma.menuItem.findUniqueOrThrow({ where: { id }, select: { isAvailable: true } });
      expect(row.isAvailable && (await linesOf(id)).length === 0).toBe(false);
    }
  });

  it('F07 integration: an ingredient used in a recipe cannot be archived or change unit', async () => {
    const id = await dish('Locked');
    await recipes.replaceRecipe(id, { lines: [{ ingredientId: ing.cheese, quantityPerDish: '5' }] }, owner);
    await expect(ingredients.update(ing.cheese, { isArchived: true }, owner)).rejects.toThrow(ConflictException);
    await expect(ingredients.update(ing.cheese, { unit: 'ML' }, owner)).rejects.toThrow(ConflictException);
  });

  it('database backstops: quantity CHECK, primary key and ingredient FK', async () => {
    const id = await dish('Backstops');
    await expect(
      prisma.recipeIngredient.create({ data: { menuItemId: id, ingredientId: ing.flour, quantityPerDish: '0' } }),
    ).rejects.toThrow();
    await prisma.recipeIngredient.create({ data: { menuItemId: id, ingredientId: ing.flour, quantityPerDish: '1' } });
    await expect(
      prisma.recipeIngredient.create({ data: { menuItemId: id, ingredientId: ing.flour, quantityPerDish: '2' } }),
    ).rejects.toThrow();
    await expect(
      prisma.recipeIngredient.create({
        data: { menuItemId: id, ingredientId: '00000000-0000-4000-8000-000000000000', quantityPerDish: '1' },
      }),
    ).rejects.toThrow();
  });
});
