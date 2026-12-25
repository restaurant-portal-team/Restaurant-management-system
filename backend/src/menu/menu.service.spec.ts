import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createFakeMenuDb, fakeCategory, type FakeMenuDb, fakeMenuItem } from '../../test/support/fake-menu-db.js';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  ARCHIVE_AND_AVAILABLE_MESSAGE,
  ARCHIVED_UNAVAILABLE_MESSAGE,
  CATEGORY_LIMIT_MESSAGE,
  DUPLICATE_CATEGORY_MESSAGE,
  DUPLICATE_ITEM_MESSAGE,
  ITEM_LIMIT_MESSAGE,
  MenuService,
  normalizeDescription,
  RECIPE_REQUIRED_MESSAGE,
  UNKNOWN_CATEGORY_MESSAGE,
} from './menu.service.js';
import { MAX_CATEGORIES, MAX_MENU_ITEMS } from './menu.types.js';

const OWNER: AuthenticatedStaff = {
  id: 'owner-1',
  fullName: 'Owner One',
  email: 'o@example.com',
  role: 'OWNER',
  sessionId: 's',
};
const svc = (db: FakeMenuDb) => new MenuService(db as unknown as PrismaService);
const logs: string[] = [];

beforeEach(() => {
  logs.length = 0;
  vi.spyOn(Logger.prototype, 'log').mockImplementation((m: unknown) => {
    logs.push(String(m));
  });
});

function seeded() {
  const pizza = fakeCategory({ name: 'Pizza', nameKey: 'pizza', sortOrder: 1 });
  const drinks = fakeCategory({ name: 'Drinks', nameKey: 'drinks', sortOrder: 0 });
  const hidden = fakeCategory({ name: 'Secret', nameKey: 'secret', sortOrder: 2, isActive: false });
  const onMenu = fakeMenuItem({
    categoryId: pizza.id,
    name: 'Chicken Pizza',
    nameKey: 'chicken pizza',
    price: '1200.00',
    description: 'Cheesy',
    isAvailable: true,
  });
  const draft = fakeMenuItem({ categoryId: pizza.id, name: 'Veg Pizza', nameKey: 'veg pizza', price: '900.00' });
  const archived = fakeMenuItem({
    categoryId: pizza.id,
    name: 'Old Pizza',
    nameKey: 'old pizza',
    isArchived: true,
  });
  const hiddenItem = fakeMenuItem({ categoryId: hidden.id, name: 'Hidden', nameKey: 'hidden', isAvailable: true });
  const db = createFakeMenuDb({
    categories: [pizza, drinks, hidden],
    items: [onMenu, draft, archived, hiddenItem],
    recipes: [
      { menuItemId: onMenu.id, ingredientId: 'ing-1' },
      { menuItemId: draft.id, ingredientId: 'ing-1' },
      { menuItemId: hiddenItem.id, ingredientId: 'ing-1' },
    ],
  });
  return { db, pizza, drinks, hidden, onMenu, draft, archived, hiddenItem };
}

describe('MenuService categories', () => {
  it('creates a category with a normalised name, NFC and default sort order, and audits without the name', async () => {
    const { db } = seeded();
    const category = await svc(db).createCategory({ name: '  Desi   Khāna  ' }, OWNER, 'req-1');
    expect(category).toMatchObject({ name: 'Desi Khāna', sortOrder: 3, isActive: true, itemCount: 0 });
    expect(db.state.categories.find((c) => c.id === category.id)?.nameKey).toBe('desi khāna');
    expect(db.sql.some((s) => s.includes('pg_advisory_xact_lock'))).toBe(true);
    expect(logs).toEqual([`menu_category_created actor=owner-1 target=${category.id} [req-1]`]);
  });

  it('rejects duplicate names by case and spacing (409) and invalid names (400)', async () => {
    const { db } = seeded();
    await expect(svc(db).createCategory({ name: ' PIZZA ' }, OWNER)).rejects.toThrow(
      new ConflictException(DUPLICATE_CATEGORY_MESSAGE),
    );
    await expect(svc(db).createCategory({ name: 'Bad\tName' }, OWNER)).rejects.toThrow(BadRequestException);
    await expect(svc(db).createCategory({ name: 'x'.repeat(81) }, OWNER)).rejects.toThrow(BadRequestException);
  });

  it('enforces the 50-category limit (inactive included)', async () => {
    const db = createFakeMenuDb({
      categories: Array.from({ length: MAX_CATEGORIES }, (_, i) => fakeCategory({ name: `C${i}`, nameKey: `c${i}` })),
    });
    await expect(svc(db).createCategory({ name: 'One more' }, OWNER)).rejects.toThrow(
      new ConflictException(CATEGORY_LIMIT_MESSAGE),
    );
  });

  it('lists categories by sort order with counts of non-archived and available dishes', async () => {
    const { db } = seeded();
    const list = await svc(db).listCategories();
    expect(list.map((c) => [c.name, c.itemCount, c.availableCount])).toEqual([
      ['Drinks', 0, 0],
      ['Pizza', 2, 1],
      ['Secret', 1, 1],
    ]);
  });

  it('updates name, sort order and active state; no-op updates do not write; unknown id -> 404', async () => {
    const { db, pizza } = seeded();
    const updated = await svc(db).updateCategory(pizza.id, { name: 'Pizzas', sortOrder: 5, isActive: false }, OWNER);
    expect(updated).toMatchObject({ name: 'Pizzas', sortOrder: 5, isActive: false, itemCount: 2 });
    expect(logs.at(-1)).toContain('fields=name,sortOrder,isActive');
    logs.length = 0;
    await svc(db).updateCategory(pizza.id, { name: 'Pizzas' }, OWNER);
    expect(logs).toEqual([]);
    await expect(
      svc(db).updateCategory('0190a000-0000-7000-8000-0000000000ff', { isActive: true }, OWNER),
    ).rejects.toThrow(NotFoundException);
    await expect(svc(db).updateCategory(pizza.id, {}, OWNER)).rejects.toThrow(BadRequestException);
  });

  it('renaming into an existing name -> 409', async () => {
    const { db, pizza } = seeded();
    await expect(svc(db).updateCategory(pizza.id, { name: 'drinks' }, OWNER)).rejects.toThrow(
      new ConflictException(DUPLICATE_CATEGORY_MESSAGE),
    );
  });
});

describe('MenuService dishes', () => {
  it('creates a dish that is NOT on the menu (D1), with exact price and normalised description', async () => {
    const { db, pizza } = seeded();
    const item = await svc(db).createItem(
      { name: ' Fajita  Pizza ', categoryId: pizza.id, description: '  Spicy\r\nwith onions  ', price: '1450.5' },
      OWNER,
      'r',
    );
    expect(item).toMatchObject({
      name: 'Fajita Pizza',
      categoryName: 'Pizza',
      description: 'Spicy\nwith onions',
      price: '1450.50',
      isAvailable: false,
      isArchived: false,
      hasRecipe: false,
      status: 'draft',
    });
    expect(logs).toEqual([`menu_item_created actor=owner-1 target=${item.id} [r]`]);
  });

  it('validates price, description and category', async () => {
    const { db, pizza } = seeded();
    const base = { name: 'X', categoryId: pizza.id, price: '10' };
    await expect(svc(db).createItem({ ...base, price: '10.001' }, OWNER)).rejects.toThrow(BadRequestException);
    await expect(svc(db).createItem({ ...base, price: '0' }, OWNER)).rejects.toThrow(BadRequestException);
    await expect(svc(db).createItem({ ...base, description: 'a\u0000b' }, OWNER)).rejects.toThrow(BadRequestException);
    await expect(svc(db).createItem({ ...base, description: 'd'.repeat(501) }, OWNER)).rejects.toThrow(
      BadRequestException,
    );
    await expect(
      svc(db).createItem({ ...base, categoryId: '0190a000-0000-7000-8000-0000000000ff' }, OWNER),
    ).rejects.toThrow(new BadRequestException(UNKNOWN_CATEGORY_MESSAGE));
    expect(db.state.items).toHaveLength(4);
  });

  it('description: empty clears, 500 code points allowed (emoji counted once)', () => {
    expect(normalizeDescription('   ')).toBeNull();
    expect(normalizeDescription(null)).toBeNull();
    expect(normalizeDescription('😀'.repeat(500))).toHaveLength(1000);
  });

  it('dish names are unique per category (case/spacing), but may repeat across categories', async () => {
    const { db, pizza, drinks } = seeded();
    await expect(
      svc(db).createItem({ name: 'CHICKEN  pizza', categoryId: pizza.id, price: '1' }, OWNER),
    ).rejects.toThrow(new ConflictException(DUPLICATE_ITEM_MESSAGE));
    await expect(
      svc(db).createItem({ name: 'Chicken Pizza', categoryId: drinks.id, price: '1' }, OWNER),
    ).resolves.toMatchObject({ categoryName: 'Drinks' });
  });

  it('enforces the 500-dish limit (archived included) and rolls back', async () => {
    const category = fakeCategory();
    const db = createFakeMenuDb({
      categories: [category],
      items: Array.from({ length: MAX_MENU_ITEMS }, (_, i) =>
        fakeMenuItem({ categoryId: category.id, name: `D${i}`, nameKey: `d${i}`, isArchived: i % 2 === 0 }),
      ),
    });
    await expect(svc(db).createItem({ name: 'New', categoryId: category.id, price: '1' }, OWNER)).rejects.toThrow(
      new ConflictException(ITEM_LIMIT_MESSAGE),
    );
    expect(db.state.items).toHaveLength(MAX_MENU_ITEMS);
  });

  it('D1: refuses to put a dish without a recipe on the menu (409) and changes nothing', async () => {
    const { db, pizza } = seeded();
    const created = await svc(db).createItem({ name: 'No Recipe', categoryId: pizza.id, price: '5' }, OWNER);
    await expect(svc(db).updateItem(created.id, { isAvailable: true, price: '6' }, OWNER)).rejects.toThrow(
      new ConflictException(RECIPE_REQUIRED_MESSAGE),
    );
    expect(db.state.items.find((i) => i.id === created.id)).toMatchObject({ isAvailable: false, price: '5.00' });
    expect(db.sql.some((s) => s.includes('FOR UPDATE'))).toBe(true);
  });

  it('D1: a dish with a recipe can go on and off the menu', async () => {
    const { db, draft } = seeded();
    expect(await svc(db).updateItem(draft.id, { isAvailable: true }, OWNER)).toMatchObject({ status: 'available' });
    expect(await svc(db).updateItem(draft.id, { isAvailable: false }, OWNER)).toMatchObject({ status: 'draft' });
    expect(logs.at(-1)).toContain('fields=isAvailable');
  });

  it('archiving takes the dish off the menu; archived dishes cannot be made available; unarchive stays off', async () => {
    const { db, onMenu } = seeded();
    const archived = await svc(db).updateItem(onMenu.id, { isArchived: true }, OWNER);
    expect(archived).toMatchObject({ isArchived: true, isAvailable: false, status: 'archived' });
    expect(logs.at(-1)).toContain('fields=isArchived,isAvailable');
    await expect(svc(db).updateItem(onMenu.id, { isAvailable: true }, OWNER)).rejects.toThrow(
      new ConflictException(ARCHIVED_UNAVAILABLE_MESSAGE),
    );
    expect(await svc(db).updateItem(onMenu.id, { isArchived: false }, OWNER)).toMatchObject({ status: 'draft' });
    await expect(svc(db).updateItem(onMenu.id, { isArchived: true, isAvailable: true }, OWNER)).rejects.toThrow(
      new BadRequestException(ARCHIVE_AND_AVAILABLE_MESSAGE),
    );
  });

  it('unarchive + available in one request still requires a recipe', async () => {
    const { db, archived } = seeded();
    await expect(svc(db).updateItem(archived.id, { isArchived: false, isAvailable: true }, OWNER)).rejects.toThrow(
      new ConflictException(RECIPE_REQUIRED_MESSAGE),
    );
    expect(db.state.items.find((i) => i.id === archived.id)?.isArchived).toBe(true);
  });

  it('edits name, price, description and category; moving into a category with the same name -> 409', async () => {
    const { db, onMenu, drinks, pizza } = seeded();
    const moved = await svc(db).updateItem(
      onMenu.id,
      { name: 'Tikka Pizza', price: '1300', description: null, categoryId: drinks.id },
      OWNER,
    );
    expect(moved).toMatchObject({ name: 'Tikka Pizza', price: '1300.00', description: null, categoryName: 'Drinks' });
    expect(logs.at(-1)).toContain('fields=name,categoryId,description,price');
    await svc(db).createItem({ name: 'Veg Pizza', categoryId: drinks.id, price: '1' }, OWNER);
    const veg = db.state.items.find((i) => i.nameKey === 'veg pizza' && i.categoryId === drinks.id);
    await expect(svc(db).updateItem(veg?.id ?? '', { categoryId: pizza.id }, OWNER)).rejects.toThrow(
      new ConflictException(DUPLICATE_ITEM_MESSAGE),
    );
  });

  it('identical values are a no-op; unknown dish -> 404; unknown target category -> 400; empty body -> 400', async () => {
    const { db, onMenu } = seeded();
    const before = db.state.items.find((i) => i.id === onMenu.id)?.updatedAt;
    await svc(db).updateItem(onMenu.id, { name: 'Chicken Pizza', price: '1200', isAvailable: true }, OWNER);
    expect(db.state.items.find((i) => i.id === onMenu.id)?.updatedAt).toBe(before);
    expect(logs).toEqual([]);
    await expect(svc(db).updateItem('0190a000-0000-7000-8000-0000000000ff', { price: '1' }, OWNER)).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      svc(db).updateItem(onMenu.id, { categoryId: '0190a000-0000-7000-8000-0000000000fe' }, OWNER),
    ).rejects.toThrow(new BadRequestException(UNKNOWN_CATEGORY_MESSAGE));
    await expect(svc(db).updateItem(onMenu.id, {}, OWNER)).rejects.toThrow(BadRequestException);
  });

  it('maps transient database errors to 503', async () => {
    const { db, pizza } = seeded();
    db.failNextTransaction(Object.assign(new Error('timeout'), { code: 'P2028' }));
    await expect(svc(db).createItem({ name: 'Z', categoryId: pizza.id, price: '1' }, OWNER)).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('lists dishes with category, status and search filters', async () => {
    const { db, pizza } = seeded();
    const all = await svc(db).listItems({});
    expect(all.map((i) => i.name)).toEqual(['Chicken Pizza', 'Hidden', 'Old Pizza', 'Veg Pizza']);
    expect((await svc(db).listItems({ status: 'draft' })).map((i) => i.name)).toEqual(['Veg Pizza']);
    expect((await svc(db).listItems({ status: 'archived' })).map((i) => i.name)).toEqual(['Old Pizza']);
    expect((await svc(db).listItems({ categoryId: pizza.id, q: ' PIZZA ' })).map((i) => i.name)).toEqual([
      'Chicken Pizza',
      'Old Pizza',
      'Veg Pizza',
    ]);
    await expect(svc(db).listItems({ q: 'a\u0007' })).rejects.toThrow(BadRequestException);
  });
});

describe('MenuService public menu', () => {
  it('returns only active categories with available, non-archived dishes and only allowlisted fields', async () => {
    const { db, onMenu, pizza } = seeded();
    const menu = await svc(db).publicMenu();
    expect(menu).toEqual([
      {
        id: pizza.id,
        name: 'Pizza',
        items: [{ id: onMenu.id, name: 'Chicken Pizza', description: 'Cheesy', price: '1200.00', imageUrl: null }],
      },
    ]);
  });
});
