/**
 * In-memory stand-in for the Prisma calls made by MenuService (F09). It enforces the real unique indexes
 * (menu_categories_name_key_key, menu_items_category_id_name_key_key) and the FK category -> item, serialises
 * $transaction calls and restores a snapshot when a transaction throws (rollback). Real PostgreSQL behaviour is covered
 * by test/db-isolated/f09-menu.db-spec.ts.
 */
import { randomUUID } from 'node:crypto';
import { prismaUniqueError } from './fake-inventory-db.js';

export interface FakeCategory {
  id: string;
  name: string;
  nameKey: string;
  sortOrder: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface FakeMenuItem {
  id: string;
  categoryId: string;
  name: string;
  nameKey: string;
  description: string | null;
  price: string;
  imageUrl: string | null;
  isAvailable: boolean;
  isArchived: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface FakeRecipe {
  menuItemId: string;
  ingredientId: string;
}

let clock = Date.parse('2026-12-17T09:00:00.000Z');
const tick = (): Date => new Date((clock += 1000));

export function fakeCategory(overrides: Partial<FakeCategory> = {}): FakeCategory {
  const at = tick();
  return {
    id: randomUUID(),
    name: 'Pizza',
    nameKey: 'pizza',
    sortOrder: 0,
    isActive: true,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

export function fakeMenuItem(overrides: Partial<FakeMenuItem> & { categoryId: string }): FakeMenuItem {
  const at = tick();
  return {
    id: randomUUID(),
    name: 'Chicken Pizza',
    nameKey: 'chicken pizza',
    description: null,
    price: '1200.00',
    imageUrl: null,
    isAvailable: false,
    isArchived: false,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

type Select = Record<string, unknown>;
type OrderBy = Record<string, 'asc' | 'desc'>[];

function sortRows<T extends object>(rows: T[], orderBy?: OrderBy): T[] {
  if (!orderBy) return rows;
  return [...rows].sort((a, b) => {
    for (const clause of orderBy) {
      const [field, direction] = Object.entries(clause)[0] ?? [];
      if (field === undefined) continue;
      const x = (a as Record<string, unknown>)[field] as string | number;
      const y = (b as Record<string, unknown>)[field] as string | number;
      if (x < y) return direction === 'desc' ? 1 : -1;
      if (x > y) return direction === 'desc' ? -1 : 1;
    }
    return 0;
  });
}

function matches(row: object, where?: Record<string, unknown>): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value);
}

/** Wraps synchronous fake methods so they return promises like Prisma (sync throws become rejections). */
function asyncify<T extends Record<string, (...args: never[]) => unknown>>(
  methods: T,
): { [K in keyof T]: (...args: Parameters<T[K]>) => Promise<Awaited<ReturnType<T[K]>>> } {
  return Object.fromEntries(
    Object.entries(methods).map(([key, fn]) => [
      key,
      (...args: never[]) => {
        try {
          return Promise.resolve(fn(...args));
        } catch (error: unknown) {
          return Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
      },
    ]),
  ) as never;
}

export function createFakeMenuDb(
  seed: { categories?: FakeCategory[]; items?: FakeMenuItem[]; recipes?: FakeRecipe[] } = {},
) {
  const state = {
    categories: [...(seed.categories ?? [])],
    items: [...(seed.items ?? [])],
    recipes: [...(seed.recipes ?? [])],
  };
  const sql: string[] = [];
  let pendingFailure: Error | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  function projectCategory(row: FakeCategory, select: Select): Record<string, unknown> {
    return Object.fromEntries(Object.keys(select).map((k) => [k, (row as unknown as Record<string, unknown>)[k]]));
  }

  function projectItem(row: FakeMenuItem, select: Select): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(select)) {
      if (key === 'category') {
        const category = state.categories.find((c) => c.id === row.categoryId);
        out.category = { name: category?.name };
      } else if (key === '_count') {
        out._count = { recipeIngredients: state.recipes.filter((r) => r.menuItemId === row.id).length };
      } else {
        out[key] = (row as unknown as Record<string, unknown>)[key];
      }
    }
    return out;
  }

  function assertCategoryUnique(nameKey: string, exceptId?: string): void {
    if (state.categories.some((c) => c.nameKey === nameKey && c.id !== exceptId)) {
      throw prismaUniqueError('menu_categories_name_key_key');
    }
  }

  function assertItemUnique(categoryId: string, nameKey: string, exceptId?: string): void {
    if (state.items.some((i) => i.categoryId === categoryId && i.nameKey === nameKey && i.id !== exceptId)) {
      throw prismaUniqueError('menu_items_category_id_name_key_key');
    }
  }

  const menuCategory = asyncify({
    findMany: (args: { where?: Record<string, unknown>; select: Select; orderBy?: OrderBy; take?: number }) =>
      sortRows(
        state.categories.filter((c) => matches(c, args.where)),
        args.orderBy,
      )
        .slice(0, args.take)
        .map((c) => projectCategory(c, args.select)),
    count: () => state.categories.length,
    findUnique: (args: { where: { id: string }; select: Select }) => {
      const row = state.categories.find((c) => c.id === args.where.id);
      return row ? projectCategory(row, args.select) : null;
    },
    create: (args: { data: Omit<FakeCategory, 'id' | 'createdAt' | 'updatedAt' | 'isActive'>; select: Select }) => {
      assertCategoryUnique(args.data.nameKey);
      const row = fakeCategory({ ...args.data });
      state.categories.push(row);
      return projectCategory(row, args.select);
    },
    update: (args: { where: { id: string }; data: Partial<FakeCategory>; select: Select }) => {
      const row = state.categories.find((c) => c.id === args.where.id);
      if (!row) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
      if (args.data.nameKey !== undefined) assertCategoryUnique(args.data.nameKey, row.id);
      Object.assign(row, args.data, { updatedAt: tick() });
      return projectCategory(row, args.select);
    },
  });

  const menuItem = asyncify({
    findMany: (args: { where?: Record<string, unknown>; select: Select; orderBy?: OrderBy; take?: number }) =>
      sortRows(
        state.items.filter((i) => matches(i, args.where)),
        args.orderBy,
      )
        .slice(0, args.take)
        .map((i) => projectItem(i, args.select)),
    count: () => state.items.length,
    findUnique: (args: { where: { id: string }; select: Select }) => {
      const row = state.items.find((i) => i.id === args.where.id);
      return row ? projectItem(row, args.select) : null;
    },
    findUniqueOrThrow: (args: { where: { id: string }; select: Select }) => {
      const row = state.items.find((i) => i.id === args.where.id);
      if (!row) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
      return projectItem(row, args.select);
    },
    create: (args: {
      data: Pick<FakeMenuItem, 'name' | 'nameKey' | 'categoryId' | 'description' | 'price'>;
      select: Select;
    }) => {
      if (!state.categories.some((c) => c.id === args.data.categoryId)) {
        throw Object.assign(new Error('Foreign key constraint violated'), { code: 'P2003' });
      }
      assertItemUnique(args.data.categoryId, args.data.nameKey);
      const row = fakeMenuItem({ ...args.data });
      state.items.push(row);
      return projectItem(row, args.select);
    },
    update: (args: { where: { id: string }; data: Partial<FakeMenuItem>; select: Select }) => {
      const row = state.items.find((i) => i.id === args.where.id);
      if (!row) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
      assertItemUnique(args.data.categoryId ?? row.categoryId, args.data.nameKey ?? row.nameKey, row.id);
      Object.assign(row, args.data, { updatedAt: tick() });
      return projectItem(row, args.select);
    },
  });

  const recipeIngredient = asyncify({
    count: (args: { where: { menuItemId: string } }) =>
      state.recipes.filter((r) => r.menuItemId === args.where.menuItemId).length,
  });

  const $executeRaw = (strings: TemplateStringsArray): Promise<number> => {
    sql.push(strings.join('?'));
    return Promise.resolve(0);
  };

  const $queryRaw = (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
    const text = strings.join('?');
    sql.push(text);
    if (text.includes('FROM menu_items') && text.includes('FOR UPDATE')) {
      const row = state.items.find((i) => i.id === values[0]);
      return Promise.resolve(
        row ? [{ category_id: row.categoryId, is_available: row.isAvailable, is_archived: row.isArchived }] : [],
      );
    }
    return Promise.reject(new Error(`fake-menu-db: unsupported raw query: ${text}`));
  };

  const txClient = { menuCategory, menuItem, recipeIngredient, $executeRaw, $queryRaw };

  const $transaction = <T>(fn: (tx: typeof txClient) => Promise<T>): Promise<T> => {
    const run = queue.then(async () => {
      if (pendingFailure !== null) {
        const failure = pendingFailure;
        pendingFailure = null;
        throw failure;
      }
      const snapshot = structuredClone(state);
      try {
        return await fn(txClient);
      } catch (error: unknown) {
        state.categories = snapshot.categories;
        state.items = snapshot.items;
        state.recipes = snapshot.recipes;
        throw error;
      }
    });
    queue = run.catch(() => undefined);
    return run;
  };

  return {
    ...txClient,
    $transaction,
    state,
    sql,
    failNextTransaction(error: Error) {
      pendingFailure = error;
    },
  };
}

export type FakeMenuDb = ReturnType<typeof createFakeMenuDb>;
