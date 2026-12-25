import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import {
  DEMO_CATEGORIES,
  DEMO_DISHES,
  DEMO_INGREDIENTS,
  DEMO_STAFF,
  DEMO_TABLES,
} from './demo-seed.data.js';
import { SeedRefusal } from './demo-seed.guard.js';
import {
  DemoSeedRunner,
  type SeedServices,
  validated,
} from './demo-seed.runner.js';
import { CreateTableDto } from '../tables/dto/tables.dto.js';

const ACTOR: AuthenticatedStaff = {
  id: '01a2abeb-1b9a-7050-9b29-6efebd96baaa',
  fullName: 'Owner',
  email: 'owner@example.test',
  role: 'OWNER',
  sessionId: 'demo-seed',
};

interface Row {
  id: string;
  name: string;
  [key: string]: unknown;
}

/** In-memory fakes with the same create/list contract as the services (only fields the runner reads). */
function fakeServices(
  initial: {
    tables?: object[];
    ingredients?: Row[];
    categories?: Row[];
    items?: Row[];
    staff?: object[];
  } = {},
) {
  let n = 0;
  const id = (): string =>
    `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const state = {
    tables: [...(initial.tables ?? [])] as {
      id: string;
      number: number;
      label: string | null;
    }[],
    ingredients: [...(initial.ingredients ?? [])],
    categories: [...(initial.categories ?? [])],
    items: [...(initial.items ?? [])],
    staff: [...(initial.staff ?? [])] as {
      id: string;
      email: string;
      role: string;
      fullName: string;
    }[],
    recipes: new Map<string, unknown>(),
    calls: [] as string[],
  };
  const services = {
    tables: {
      list: vi.fn(() => Promise.resolve(state.tables)),
      create: vi.fn((dto: { number: number; label: string }) => {
        state.calls.push(`table:${String(dto.number)}`);
        state.tables.push({ id: id(), number: dto.number, label: dto.label });
        return Promise.resolve({
          table: {},
          orderingLink: { url: 'SECRET-LINK' },
        });
      }),
    },
    ingredients: {
      list: vi.fn(() => Promise.resolve(state.ingredients)),
      create: vi.fn(
        (dto: {
          name: string;
          unit: string;
          initialStock: string;
          minimumStock: string;
        }) => {
          state.calls.push(`ingredient:${dto.name}:${dto.initialStock}`);
          state.ingredients.push({
            id: id(),
            name: dto.name,
            unit: dto.unit,
            minimumStock: `${dto.minimumStock}.000`,
            isArchived: false,
          });
          return Promise.resolve({});
        },
      ),
    },
    menu: {
      listCategories: vi.fn(() => Promise.resolve(state.categories)),
      createCategory: vi.fn((dto: { name: string }) => {
        state.calls.push(`category:${dto.name}`);
        state.categories.push({ id: id(), name: dto.name, isActive: true });
        return Promise.resolve({});
      }),
      listItems: vi.fn(() => Promise.resolve(state.items)),
      createItem: vi.fn(
        (dto: {
          name: string;
          categoryId: string;
          price: string;
          description: string;
        }) => {
          state.calls.push(`dish:${dto.name}`);
          const item = {
            id: id(),
            name: dto.name,
            categoryId: dto.categoryId,
            categoryName: state.categories.find((c) => c.id === dto.categoryId)
              ?.name,
            price: `${dto.price}.00`,
            description: dto.description,
            isArchived: false,
            isAvailable: false,
          };
          state.items.push(item);
          return Promise.resolve(item);
        },
      ),
      updateItem: vi.fn((itemId: string, dto: { isAvailable: boolean }) => {
        state.calls.push(`available:${itemId}:${String(dto.isAvailable)}`);
        const item = state.items.find((i) => i.id === itemId);
        if (item) item.isAvailable = dto.isAvailable;
        return Promise.resolve({});
      }),
    },
    recipes: {
      getRecipe: vi.fn((itemId: string) => {
        const lines = (state.recipes.get(itemId) ?? []) as {
          ingredientId: string;
          quantityPerDish: string;
        }[];
        return Promise.resolve({
          menuItemId: itemId,
          lines: lines.map((l) => ({
            ingredientId: l.ingredientId,
            name:
              state.ingredients.find((i) => i.id === l.ingredientId)?.name ??
              '?',
            unit: 'G',
            quantityPerDish: `${l.quantityPerDish}.000`,
          })),
        });
      }),
      replaceRecipe: vi.fn((itemId: string, dto: { lines: unknown[] }) => {
        state.calls.push(`recipe:${itemId}:${String(dto.lines.length)}`);
        state.recipes.set(itemId, dto.lines);
        return Promise.resolve({});
      }),
    },
    staff: {
      list: vi.fn(() => Promise.resolve(state.staff)),
      create: vi.fn(
        (dto: { email: string; role: string; fullName: string }) => {
          state.calls.push(`staff:${dto.email}`);
          state.staff.push({ id: id(), ...dto });
          return Promise.resolve({
            staff: {},
            setupLink: { url: 'SECRET-SETUP' },
          });
        },
      ),
    },
  };
  return { state, services: services as unknown as SeedServices };
}

describe('DemoSeedRunner (F21 D2)', () => {
  it('creates all demo data through the services in dependency order with the owner as actor', async () => {
    const { state, services } = fakeServices();
    const summary = await new DemoSeedRunner(services, ACTOR).run();

    expect(summary.created.ingredients).toHaveLength(DEMO_INGREDIENTS.length);
    expect(summary.created.categories).toHaveLength(DEMO_CATEGORIES.length);
    expect(summary.created.dishes).toHaveLength(DEMO_DISHES.length);
    expect(summary.created.tables).toHaveLength(DEMO_TABLES.length);
    expect(summary.created.staff).toHaveLength(DEMO_STAFF.length);
    // Ingredients get their stock through create (INITIAL_STOCK movement inside the service).
    expect(state.calls[0]).toBe(`ingredient:Demo Chicken:20000`);
    // Each dish: create (draft) -> recipe -> available, never available before its recipe exists (D1).
    const firstDish = state.calls.findIndex((c) => c.startsWith('dish:'));
    expect(state.calls[firstDish + 1]).toMatch(/^recipe:.*:4$/);
    expect(state.calls[firstDish + 2]).toMatch(/:true$/);
    for (const call of Object.values(services).flatMap(
      (s: Record<string, { mock?: { calls: unknown[][] } }>) =>
        Object.values(s).flatMap((fn) => fn.mock?.calls ?? []),
    )) {
      if (
        call.length >= 2 &&
        typeof call[1] === 'object' &&
        call[1] !== null &&
        'role' in call[1]
      ) {
        expect(call[1]).toBe(ACTOR);
      }
    }
    // Discarded links never reach the summary.
    expect(JSON.stringify(summary)).not.toMatch(/SECRET/);
  });

  it('is idempotent: a second run creates nothing and writes nothing', async () => {
    const { state, services } = fakeServices();
    await new DemoSeedRunner(services, ACTOR).run();
    const writes = state.calls.length;
    const second = await new DemoSeedRunner(services, ACTOR).run();
    expect(state.calls).toHaveLength(writes);
    expect(Object.values(second.created).flat()).toEqual([]);
    expect(second.existing.dishes).toHaveLength(DEMO_DISHES.length);
    expect(second.existing.staff).toHaveLength(DEMO_STAFF.length);
  });

  it('skips existing demo records without modifying them (case-insensitive names)', async () => {
    const { state, services } = fakeServices({
      ingredients: [
        {
          id: '00000000-0000-4000-8000-9999999999a1',
          name: 'demo chicken',
          unit: 'G',
          minimumStock: '3000.000',
          isArchived: false,
        },
      ],
      tables: [{ id: 't1', number: 8101, label: 'Demo' }],
    });
    const summary = await new DemoSeedRunner(services, ACTOR).run();
    expect(summary.existing.ingredients).toEqual(['Demo Chicken']);
    expect(summary.existing.tables).toEqual(['Table 8101']);
    expect(state.calls).not.toContain('ingredient:Demo Chicken:20000');
    expect(state.calls).not.toContain('table:8101');
  });

  it.each([
    [
      'an unrelated table using a demo number',
      { tables: [{ id: 't', number: 8102, label: 'Patio' }] },
    ],
    [
      'an archived demo ingredient',
      {
        ingredients: [
          { id: 'i', name: 'Demo Milk', unit: 'ML', isArchived: true },
        ],
      },
    ],
    [
      'a demo ingredient with another unit',
      {
        ingredients: [
          { id: 'i', name: 'Demo Milk', unit: 'G', isArchived: false },
        ],
      },
    ],
    [
      'an inactive demo category',
      { categories: [{ id: 'c', name: 'Demo Drinks', isActive: false }] },
    ],
    [
      'an archived demo dish',
      { items: [{ id: 'd', name: 'Demo Plain Naan', isArchived: true }] },
    ],
    [
      'a demo email with another role',
      {
        staff: [
          {
            id: 's',
            email: 'DEMO.WAITER@example.test',
            role: 'KITCHEN_STAFF',
            fullName: 'X',
          },
        ],
      },
    ],
  ])('refuses before any write when there is %s', async (_name, initial) => {
    const { state, services } = fakeServices(initial);
    await expect(new DemoSeedRunner(services, ACTOR).run()).rejects.toThrow(
      SeedRefusal,
    );
    expect(state.calls).toEqual([]);
  });

  /** A complete first run, then the state an interruption would have left for one dish. */
  async function seededThen(
    change: (state: ReturnType<typeof fakeServices>['state']) => void,
  ) {
    const fake = fakeServices();
    await new DemoSeedRunner(fake.services, ACTOR).run();
    change(fake.state);
    fake.state.calls.length = 0;
    return fake;
  }
  const naan = (state: ReturnType<typeof fakeServices>['state']) => {
    const item = state.items.find((i) => i.name === 'Demo Plain Naan');
    if (item === undefined) throw new Error('fixture');
    return item;
  };

  it('resumes an interrupted run: a demo dish without its recipe gets the recipe, then goes on the menu', async () => {
    const { state, services } = await seededThen((s) => {
      const item = naan(s);
      item.isAvailable = false;
      s.recipes.delete(item.id);
    });
    const summary = await new DemoSeedRunner(services, ACTOR).run();
    const id = naan(state).id;
    expect(state.calls).toEqual([`recipe:${id}:2`, `available:${id}:true`]);
    expect(summary.resumed).toEqual(['Demo Plain Naan']);
    expect(Object.values(summary.created).flat()).toEqual([]);
  });

  it('resumes a demo dish that has its demo recipe but is not on the menu yet (availability only)', async () => {
    const { state, services } = await seededThen((s) => {
      naan(s).isAvailable = false;
    });
    const summary = await new DemoSeedRunner(services, ACTOR).run();
    expect(state.calls).toEqual([`available:${naan(state).id}:true`]);
    expect(summary.resumed).toEqual(['Demo Plain Naan']);
  });

  it.each([
    [
      'another price',
      (s: ReturnType<typeof fakeServices>['state']) =>
        (naan(s).price = '75.00'),
    ],
    [
      'another category',
      (s: ReturnType<typeof fakeServices>['state']) =>
        (naan(s).categoryName = 'Demo Drinks'),
    ],
    [
      'another description',
      (s: ReturnType<typeof fakeServices>['state']) =>
        (naan(s).description = 'Changed'),
    ],
    [
      'another recipe',
      (s: ReturnType<typeof fakeServices>['state']) => {
        const id = naan(s).id;
        const lines = s.recipes.get(id) as { quantityPerDish: string }[];
        s.recipes.set(id, [{ ...lines[0], quantityPerDish: '999' }, lines[1]]);
      },
    ],
    [
      'no recipe while on the menu',
      (s: ReturnType<typeof fakeServices>['state']) => {
        s.recipes.delete(naan(s).id);
      },
    ],
    [
      'an ingredient with another minimum stock',
      (s: ReturnType<typeof fakeServices>['state']) => {
        const milk = s.ingredients.find((i) => i.name === 'Demo Milk');
        if (milk) milk.minimumStock = '1.000';
      },
    ],
  ])(
    'refuses instead of reusing or overwriting an existing demo record with %s',
    async (_name, change) => {
      const { state, services } = await seededThen(change);
      await expect(new DemoSeedRunner(services, ACTOR).run()).rejects.toThrow(
        SeedRefusal,
      );
      expect(state.calls).toEqual([]);
    },
  );

  it('validates every body like the global ValidationPipe (unknown fields and bad values refused)', async () => {
    await expect(
      validated(CreateTableDto, { number: 9101, label: 'Demo' }),
    ).resolves.toBeInstanceOf(CreateTableDto);
    await expect(
      validated(CreateTableDto, {
        number: 9101,
        label: 'Demo',
        isActive: true,
      }),
    ).rejects.toThrow(SeedRefusal);
    await expect(validated(CreateTableDto, { number: 0 })).rejects.toThrow(
      SeedRefusal,
    );
  });

  it('demo data is clearly identifiable and contains no credential-like values', () => {
    for (const name of [
      ...DEMO_INGREDIENTS,
      ...DEMO_CATEGORIES,
      ...DEMO_DISHES,
    ].map((x) => x.name)) {
      expect(name.startsWith('Demo ')).toBe(true);
    }
    for (const table of DEMO_TABLES) {
      expect(table.label).toBe('Demo');
      // Outside the ranges reserved by the isolated live suites (9000-9999, 8999) and the F20 fixture (8920).
      expect(
        table.number >= 9000 || table.number === 8999 || table.number === 8920,
      ).toBe(false);
    }
    for (const staff of DEMO_STAFF)
      expect(staff.email.endsWith('@example.test')).toBe(true);
    const text = JSON.stringify({
      DEMO_INGREDIENTS,
      DEMO_CATEGORIES,
      DEMO_DISHES,
      DEMO_TABLES,
      DEMO_STAFF,
    });
    expect(text).not.toMatch(/password|token|secret/i);
    for (const dish of DEMO_DISHES) {
      for (const ingredient of Object.keys(dish.recipe)) {
        expect(DEMO_INGREDIENTS.some((i) => i.name === ingredient)).toBe(true);
      }
    }
  });
});
