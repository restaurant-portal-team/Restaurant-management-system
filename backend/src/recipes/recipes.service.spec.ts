import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { fakeCategory, fakeMenuItem } from '../../test/support/fake-menu-db.js';
import { createFakeRecipeDb, fakeIngredient, type FakeRecipeDb } from '../../test/support/fake-recipe-db.js';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { ITEM_NOT_FOUND_MESSAGE } from '../menu/menu.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  ARCHIVED_INGREDIENT_MESSAGE,
  DUPLICATE_LINE_MESSAGE,
  quantityMessage,
  RecipesService,
  UNKNOWN_INGREDIENT_MESSAGE,
  wholeNumberMessage,
} from './recipes.service.js';

const OWNER: AuthenticatedStaff = {
  id: 'owner-1',
  fullName: 'Owner',
  email: 'o@example.com',
  role: 'OWNER',
  sessionId: 's',
};
const svc = (db: FakeRecipeDb) => new RecipesService(db as unknown as PrismaService);
const logs: string[] = [];

beforeEach(() => {
  logs.length = 0;
  vi.spyOn(Logger.prototype, 'log').mockImplementation((m: unknown) => {
    logs.push(String(m));
  });
});

function seeded() {
  const pizza = fakeCategory();
  const onMenu = fakeMenuItem({ categoryId: pizza.id, isAvailable: true });
  const draft = fakeMenuItem({ categoryId: pizza.id, name: 'Veg Pizza', nameKey: 'veg pizza' });
  const archivedDish = fakeMenuItem({ categoryId: pizza.id, name: 'Old', nameKey: 'old', isArchived: true });
  const cheese = fakeIngredient({ name: 'Cheese', nameKey: 'cheese', unit: 'G' });
  const flour = fakeIngredient({ name: 'Flour', nameKey: 'flour', unit: 'G' });
  const eggs = fakeIngredient({ name: 'Eggs', nameKey: 'eggs', unit: 'PCS' });
  const oldSauce = fakeIngredient({ name: 'Old sauce', nameKey: 'old sauce', unit: 'ML', isArchived: true });
  const db = createFakeRecipeDb({
    categories: [pizza],
    items: [onMenu, draft, archivedDish],
    ingredients: [cheese, flour, eggs, oldSauce],
    recipes: [{ menuItemId: onMenu.id, ingredientId: cheese.id, quantityPerDish: '150.000' }],
  });
  return { db, onMenu, draft, archivedDish, cheese, flour, eggs, oldSauce };
}

describe('RecipesService (F10)', () => {
  it('returns recipe lines sorted by ingredient name with canonical quantities; 404 for an unknown dish', async () => {
    const { db, onMenu, draft, cheese } = seeded();
    await expect(svc(db).getRecipe(onMenu.id)).resolves.toEqual({
      menuItemId: onMenu.id,
      lines: [{ ingredientId: cheese.id, name: 'Cheese', unit: 'G', quantityPerDish: '150.000' }],
    });
    await expect(svc(db).getRecipe(draft.id)).resolves.toEqual({ menuItemId: draft.id, lines: [] });
    await expect(svc(db).getRecipe('00000000-0000-4000-8000-000000000000')).rejects.toThrow(ITEM_NOT_FOUND_MESSAGE);
  });

  it('replaces a recipe atomically, returns hasRecipe and audits ids only', async () => {
    const { db, draft, cheese, flour, eggs } = seeded();
    const result = await svc(db).replaceRecipe(
      draft.id,
      {
        lines: [
          { ingredientId: flour.id, quantityPerDish: '250' },
          { ingredientId: eggs.id, quantityPerDish: '2' },
          { ingredientId: cheese.id.toUpperCase(), quantityPerDish: '0.5' },
        ],
      },
      OWNER,
      'req-1',
    );
    expect(result.recipe.lines.map((l) => [l.name, l.quantityPerDish])).toEqual([
      ['Cheese', '0.500'],
      ['Eggs', '2.000'],
      ['Flour', '250.000'],
    ]);
    expect(result.item).toMatchObject({ id: draft.id, hasRecipe: true, status: 'draft' });
    expect(result.takenOffMenu).toBe(false);
    expect(db.sql.some((s) => s.includes('FOR UPDATE'))).toBe(true);
    expect(db.sql.some((s) => s.includes('FOR SHARE'))).toBe(true);
    expect(logs).toEqual([`recipe_replaced actor=owner-1 target=${draft.id} lines=3 [req-1]`]);
    expect(logs.join()).not.toMatch(/Cheese|250/);
  });

  it('replacing drops lines that are no longer present', async () => {
    const { db, onMenu, flour } = seeded();
    await svc(db).replaceRecipe(onMenu.id, { lines: [{ ingredientId: flour.id, quantityPerDish: '100' }] }, OWNER);
    expect(db.lines()).toEqual([{ menuItemId: onMenu.id, ingredientId: flour.id, quantityPerDish: '100.000' }]);
  });

  it('identical recipe is a no-op (no writes, no audit)', async () => {
    const { db, onMenu, cheese } = seeded();
    const result = await svc(db).replaceRecipe(
      onMenu.id,
      { lines: [{ ingredientId: cheese.id, quantityPerDish: '150.0' }] },
      OWNER,
    );
    expect(result.recipe.lines).toHaveLength(1);
    expect(logs).toEqual([]);
  });

  it('D3: an empty recipe takes an available dish off the menu in the same transaction', async () => {
    const { db, onMenu } = seeded();
    const result = await svc(db).replaceRecipe(onMenu.id, { lines: [] }, OWNER, 'r');
    expect(result.takenOffMenu).toBe(true);
    expect(result.item).toMatchObject({ isAvailable: false, hasRecipe: false, status: 'draft' });
    expect(db.state.items.find((i) => i.id === onMenu.id)?.isAvailable).toBe(false);
    expect(logs[0]).toContain('lines=0 taken_off_menu=true');
  });

  it('empty recipe on a draft dish does not report takenOffMenu', async () => {
    const { db, draft } = seeded();
    await expect(svc(db).replaceRecipe(draft.id, { lines: [] }, OWNER)).resolves.toMatchObject({ takenOffMenu: false });
  });

  it('D4: an archived dish may have its recipe edited', async () => {
    const { db, archivedDish, flour } = seeded();
    const result = await svc(db).replaceRecipe(
      archivedDish.id,
      { lines: [{ ingredientId: flour.id, quantityPerDish: '10' }] },
      OWNER,
    );
    expect(result.item).toMatchObject({ status: 'archived', hasRecipe: true, isAvailable: false });
  });

  it('rejects duplicates (case-insensitive ids) before touching the database', async () => {
    const { db, draft, cheese } = seeded();
    await expect(
      svc(db).replaceRecipe(
        draft.id,
        {
          lines: [
            { ingredientId: cheese.id, quantityPerDish: '1' },
            { ingredientId: cheese.id.toUpperCase(), quantityPerDish: '2' },
          ],
        },
        OWNER,
      ),
    ).rejects.toThrow(DUPLICATE_LINE_MESSAGE);
    expect(db.sql).toEqual([]);
  });

  it.each(['0', '0.000', '0.0001', '-1', '1e3', ' 1', '1,000', '100000.001', '123456789', '', 'abc', '.5'])(
    'rejects quantity %j with a 400 naming the line',
    async (quantity) => {
      const { db, draft, cheese } = seeded();
      const error = await svc(db)
        .replaceRecipe(draft.id, { lines: [{ ingredientId: cheese.id, quantityPerDish: quantity }] }, OWNER)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toBe(quantityMessage(0));
    },
  );

  it('accepts the D2 boundaries 0.001 and 100000', async () => {
    const { db, draft, cheese, flour } = seeded();
    const result = await svc(db).replaceRecipe(
      draft.id,
      {
        lines: [
          { ingredientId: cheese.id, quantityPerDish: '0.001' },
          { ingredientId: flour.id, quantityPerDish: '100000' },
        ],
      },
      OWNER,
    );
    expect(result.recipe.lines.map((l) => l.quantityPerDish)).toEqual(['0.001', '100000.000']);
  });

  it('PCS ingredients need whole numbers (checked against the locked unit); state is rolled back', async () => {
    const { db, onMenu, flour, eggs } = seeded();
    const before = structuredClone(db.lines());
    await expect(
      svc(db).replaceRecipe(
        onMenu.id,
        {
          lines: [
            { ingredientId: flour.id, quantityPerDish: '10' },
            { ingredientId: eggs.id, quantityPerDish: '1.5' },
          ],
        },
        OWNER,
      ),
    ).rejects.toThrow(wholeNumberMessage(1));
    expect(db.lines()).toEqual(before);
  });

  it('unknown ingredient -> 400; archived ingredient -> 409; unknown dish -> 404', async () => {
    const { db, draft, cheese, oldSauce } = seeded();
    await expect(
      svc(db).replaceRecipe(
        draft.id,
        { lines: [{ ingredientId: '00000000-0000-4000-8000-000000000000', quantityPerDish: '1' }] },
        OWNER,
      ),
    ).rejects.toThrow(UNKNOWN_INGREDIENT_MESSAGE);
    await expect(
      svc(db).replaceRecipe(draft.id, { lines: [{ ingredientId: oldSauce.id, quantityPerDish: '1' }] }, OWNER),
    ).rejects.toThrow(ConflictException);
    await expect(
      svc(db).replaceRecipe(draft.id, { lines: [{ ingredientId: oldSauce.id, quantityPerDish: '1' }] }, OWNER),
    ).rejects.toThrow(ARCHIVED_INGREDIENT_MESSAGE);
    await expect(
      svc(db).replaceRecipe(
        '00000000-0000-4000-8000-000000000000',
        { lines: [{ ingredientId: cheese.id, quantityPerDish: '1' }] },
        OWNER,
      ),
    ).rejects.toThrow(NotFoundException);
    expect(db.lines()).toHaveLength(1);
    expect(logs).toEqual([]);
  });

  it('maps transient database errors to 503', async () => {
    const { db, draft } = seeded();
    db.failNextTransaction(Object.assign(new Error('timeout'), { code: 'P2028' }));
    await expect(svc(db).replaceRecipe(draft.id, { lines: [] }, OWNER)).rejects.toThrow(ServiceUnavailableException);
  });

  it('D5: concurrent saves are serialised - the last write wins and lines never mix', async () => {
    const { db, draft, cheese, flour } = seeded();
    await Promise.all([
      svc(db).replaceRecipe(draft.id, { lines: [{ ingredientId: cheese.id, quantityPerDish: '1' }] }, OWNER),
      svc(db).replaceRecipe(draft.id, { lines: [{ ingredientId: flour.id, quantityPerDish: '2' }] }, OWNER),
    ]);
    expect(db.lines().filter((l) => l.menuItemId === draft.id)).toEqual([
      { menuItemId: draft.id, ingredientId: flour.id, quantityPerDish: '2.000' },
    ]);
  });
});
