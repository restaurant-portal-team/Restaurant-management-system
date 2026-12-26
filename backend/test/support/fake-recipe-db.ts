/**
 * In-memory stand-in for the Prisma calls made by RecipesService (F10), built on the F09 menu fake so the dish
 * projections (_count.recipeIngredients -> hasRecipe) and the public menu read the same recipe rows. It enforces the
 * recipe primary key (menu_item_id, ingredient_id), both foreign keys and the quantity > 0 CHECK, serialises
 * $transaction calls and rolls back on error. Real PostgreSQL behaviour (row locks, FK, CHECK) is covered by
 * test/db-isolated/f10-recipes.db-spec.ts.
 */
import { randomUUID } from 'node:crypto';
import { createFakeMenuDb, type FakeCategory, type FakeMenuItem } from './fake-menu-db.js';

export interface FakeIngredient {
  id: string;
  name: string;
  nameKey: string;
  unit: 'G' | 'ML' | 'PCS';
  isArchived: boolean;
}

export interface FakeRecipeLine {
  menuItemId: string;
  ingredientId: string;
  quantityPerDish: string;
}

export function fakeIngredient(overrides: Partial<FakeIngredient> = {}): FakeIngredient {
  return { id: randomUUID(), name: 'Cheese', nameKey: 'cheese', unit: 'G', isArchived: false, ...overrides };
}

function wrap<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error: unknown) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

export function createFakeRecipeDb(
  seed: {
    categories?: FakeCategory[];
    items?: FakeMenuItem[];
    ingredients?: FakeIngredient[];
    recipes?: FakeRecipeLine[];
  } = {},
) {
  const menu = createFakeMenuDb({ categories: seed.categories, items: seed.items, recipes: seed.recipes });
  const ingredients = [...(seed.ingredients ?? [])];
  const lines = (): FakeRecipeLine[] => menu.state.recipes as FakeRecipeLine[];

  function project(line: FakeRecipeLine, select: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(select)) {
      if (key === 'ingredient') {
        const ingredient = ingredients.find((i) => i.id === line.ingredientId);
        out.ingredient = { name: ingredient?.name, nameKey: ingredient?.nameKey, unit: ingredient?.unit };
      } else {
        out[key] = (line as unknown as Record<string, unknown>)[key];
      }
    }
    return out;
  }

  const recipeIngredient = {
    count: (args: { where: { menuItemId: string } }) =>
      wrap(() => lines().filter((r) => r.menuItemId === args.where.menuItemId).length),
    findMany: (args: { where: { menuItemId: string }; select: Record<string, unknown> }) =>
      wrap(() =>
        lines()
          .filter((r) => r.menuItemId === args.where.menuItemId)
          .map((r) => project(r, args.select)),
      ),
    deleteMany: (args: { where: { menuItemId: string } }) =>
      wrap(() => {
        const before = lines().length;
        menu.state.recipes = lines().filter((r) => r.menuItemId !== args.where.menuItemId);
        return { count: before - menu.state.recipes.length };
      }),
    createMany: (args: { data: FakeRecipeLine[] }) =>
      wrap(() => {
        for (const row of args.data) {
          if (
            !menu.state.items.some((i) => i.id === row.menuItemId) ||
            !ingredients.some((i) => i.id === row.ingredientId)
          ) {
            throw Object.assign(new Error('Foreign key constraint violated'), { code: 'P2003' });
          }
          if (lines().some((r) => r.menuItemId === row.menuItemId && r.ingredientId === row.ingredientId)) {
            throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
          }
          if (!/^\d+\.\d{3}$/.test(row.quantityPerDish) || Number(row.quantityPerDish) <= 0) {
            throw new Error('fake-recipe-db: quantity CHECK violated');
          }
          lines().push({ ...row });
        }
        return { count: args.data.length };
      }),
  };

  const $queryRaw = (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
    const text = strings.join('?');
    if (text.includes('FROM ingredients') && text.includes('FOR SHARE')) {
      menu.sql.push(text);
      const ids = values[0] as string[];
      return Promise.resolve(
        ingredients
          .filter((i) => ids.includes(i.id))
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((i) => ({ id: i.id, unit: i.unit, is_archived: i.isArchived })),
      );
    }
    return menu.$queryRaw(strings, ...values);
  };

  const client = {
    menuCategory: menu.menuCategory,
    menuItem: menu.menuItem,
    recipeIngredient,
    $executeRaw: menu.$executeRaw,
    $queryRaw,
  };

  return {
    ...client,
    $transaction: <T>(fn: (tx: typeof client) => Promise<T>): Promise<T> => menu.$transaction(() => fn(client)),
    state: menu.state,
    ingredients,
    lines,
    sql: menu.sql,
    failNextTransaction: (error: Error) => {
      menu.failNextTransaction(error);
    },
  };
}

export type FakeRecipeDb = ReturnType<typeof createFakeRecipeDb>;
