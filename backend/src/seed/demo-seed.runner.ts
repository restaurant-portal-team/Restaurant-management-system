/**
 * F21 (decision D2): idempotent demo seed through the EXISTING application services.
 *
 * - Every write goes through the same service methods the owner API uses (same transactions, row locks, name
 *   rules, recipe/availability rule D1, INITIAL_STOCK inventory movements, audit log lines with the owner as actor).
 * - Every request body is validated with class-validator using the global ValidationPipe options first.
 * - Plan first, write second: existing demo records that match the demo data are skipped (never modified); any
 *   existing record that differs from it (an unrelated table using a demo number, an archived demo ingredient or one
 *   with another unit or minimum, a demo dish in another category or with another price, description or recipe, a
 *   demo staff email with another role, ...) refuses the whole run BEFORE the first write.
 * - Resume: the only existing state that is completed is the one an interrupted run leaves behind - a demo dish that
 *   matches the demo data but has no recipe yet, or the demo recipe but is not on the menu yet. Its missing steps are
 *   run (recipe, then availability); nothing else is changed.
 * - Created ordering links and staff setup links are discarded and never printed: the owner issues fresh ones
 *   from the Tables and Staff Management pages, so staff accounts use the normal activation workflow.
 * - Not one transaction: each service call commits on its own. A run interrupted part-way is completed by
 *   running the seed again (idempotent).
 */
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { CreateIngredientDto } from '../ingredients/dto/ingredients.dto.js';
import type { IngredientsService } from '../ingredients/ingredients.service.js';
import {
  CreateCategoryDto,
  CreateMenuItemDto,
  ListMenuItemsQuery,
  UpdateMenuItemDto,
} from '../menu/dto/menu.dto.js';
import type { MenuService } from '../menu/menu.service.js';
import { ReplaceRecipeDto } from '../recipes/dto/recipe.dto.js';
import type { RecipesService } from '../recipes/recipes.service.js';
import { CreateStaffDto } from '../staff/dto/staff.dto.js';
import type { StaffService } from '../staff/staff.service.js';
import { CreateTableDto } from '../tables/dto/tables.dto.js';
import type { TablesService } from '../tables/tables.service.js';
import {
  DEMO_CATEGORIES,
  DEMO_DISHES,
  DEMO_INGREDIENTS,
  DEMO_STAFF,
  DEMO_TABLES,
  type DemoDish,
  type DemoIngredient,
  type DemoStaff,
  type DemoTable,
} from './demo-seed.data.js';
import { SeedRefusal } from './demo-seed.guard.js';

export interface SeedServices {
  tables: Pick<TablesService, 'list' | 'create'>;
  ingredients: Pick<IngredientsService, 'list' | 'create'>;
  menu: Pick<
    MenuService,
    | 'listCategories'
    | 'createCategory'
    | 'listItems'
    | 'createItem'
    | 'updateItem'
  >;
  recipes: Pick<RecipesService, 'replaceRecipe' | 'getRecipe'>;
  staff: Pick<StaffService, 'list' | 'create'>;
}

export type SeedEntity =
  'ingredients' | 'categories' | 'dishes' | 'tables' | 'staff';

export interface SeedSummary {
  created: Record<SeedEntity, string[]>;
  existing: Record<SeedEntity, string[]>;
  /** Demo dishes an interrupted earlier run had created and this run completed. */
  resumed: string[];
}

const VALIDATION_OPTIONS = {
  whitelist: true,
  forbidNonWhitelisted: true,
  forbidUnknownValues: true,
} as const;

/** Same checks as the global ValidationPipe; refuses with property names only (no values echoed). */
export async function validated<T extends object>(
  cls: new () => T,
  plain: object,
): Promise<T> {
  const instance = plainToInstance(cls, plain);
  const errors = await validate(instance, VALIDATION_OPTIONS);
  if (errors.length > 0) {
    throw new SeedRefusal(
      `Demo data failed validation (${errors.map((e) => e.property).join(', ')}).`,
    );
  }
  return instance;
}

const key = (name: string): string =>
  name.normalize('NFC').trim().toLowerCase();

function emptySummary(): SeedSummary {
  const lists = (): Record<SeedEntity, string[]> => ({
    ingredients: [],
    categories: [],
    dishes: [],
    tables: [],
    staff: [],
  });
  return { created: lists(), existing: lists(), resumed: [] };
}

/** Exact decimal comparison of service strings ("250.000") with demo values ("250"). */
const sameNumber = (a: string, b: string): boolean => Number(a) === Number(b);

interface ResumeDish {
  id: string;
  wanted: DemoDish;
  needsRecipe: boolean;
}

interface SeedPlan {
  resume: ResumeDish[];
  ingredients: DemoIngredient[];
  categories: (typeof DEMO_CATEGORIES)[number][];
  dishes: DemoDish[];
  tables: DemoTable[];
  staff: DemoStaff[];
  summary: SeedSummary;
}

export class DemoSeedRunner {
  constructor(
    private readonly services: SeedServices,
    private readonly actor: AuthenticatedStaff,
    private readonly requestId = 'demo-seed',
  ) {}

  async run(): Promise<SeedSummary> {
    const plan = await this.plan();
    await this.write(plan);
    return plan.summary;
  }

  /** Reads current state; returns what to create, or refuses before any write. */
  async plan(): Promise<SeedPlan> {
    const { tables, ingredients, menu, staff } = this.services;
    const [tableRows, ingredientRows, categoryRows, itemRows, staffRows] =
      await Promise.all([
        tables.list(),
        ingredients.list(),
        menu.listCategories(),
        menu.listItems(new ListMenuItemsQuery()),
        staff.list(undefined),
      ]);
    const summary = emptySummary();
    const conflicts: string[] = [];
    const plan: SeedPlan = {
      resume: [],
      ingredients: [],
      categories: [],
      dishes: [],
      tables: [],
      staff: [],
      summary,
    };

    for (const wanted of DEMO_INGREDIENTS) {
      const found = ingredientRows.find(
        (row) => key(row.name) === key(wanted.name),
      );
      if (found === undefined) plan.ingredients.push(wanted);
      else if (
        found.isArchived ||
        found.unit !== wanted.unit ||
        !sameNumber(found.minimumStock, wanted.minimumStock)
      )
        conflicts.push(`ingredient "${wanted.name}"`);
      else summary.existing.ingredients.push(wanted.name);
    }
    for (const wanted of DEMO_CATEGORIES) {
      const found = categoryRows.find(
        (row) => key(row.name) === key(wanted.name),
      );
      if (found === undefined) plan.categories.push(wanted);
      else if (!found.isActive) conflicts.push(`category "${wanted.name}"`);
      else summary.existing.categories.push(wanted.name);
    }
    for (const wanted of DEMO_DISHES) {
      const found = itemRows.find((row) => key(row.name) === key(wanted.name));
      if (found === undefined) {
        plan.dishes.push(wanted);
        continue;
      }
      const state = await this.dishState(found, wanted);
      if (state === 'conflict') conflicts.push(`dish "${wanted.name}"`);
      else if (state === 'complete') summary.existing.dishes.push(wanted.name);
      else
        plan.resume.push({
          id: found.id,
          wanted,
          needsRecipe: state === 'needs-recipe',
        });
    }
    for (const wanted of DEMO_TABLES) {
      const found = tableRows.find((row) => row.number === wanted.number);
      if (found === undefined) plan.tables.push(wanted);
      else if (found.label !== wanted.label)
        conflicts.push(`table ${String(wanted.number)} (not a demo table)`);
      else summary.existing.tables.push(`Table ${String(wanted.number)}`);
    }
    for (const wanted of DEMO_STAFF) {
      const found = staffRows.find(
        (row) => key(row.email) === key(wanted.email),
      );
      if (found === undefined) plan.staff.push(wanted);
      else if (found.role !== wanted.role)
        conflicts.push(`staff "${wanted.fullName}"`);
      else summary.existing.staff.push(wanted.fullName);
    }

    if (conflicts.length > 0) {
      throw new SeedRefusal(
        `Existing records conflict with the demo data and would have to be changed: ${conflicts.join('; ')}. ` +
          'Nothing was written.',
      );
    }
    return plan;
  }

  /** Compares an existing demo dish with the demo data (category, price, description, recipe, availability). */
  private async dishState(
    found: {
      id: string;
      categoryName: string;
      price: string;
      description: string | null;
      isArchived: boolean;
      isAvailable: boolean;
    },
    wanted: DemoDish,
  ): Promise<'complete' | 'needs-recipe' | 'needs-availability' | 'conflict'> {
    if (
      found.isArchived ||
      key(found.categoryName) !== key(wanted.category) ||
      !sameNumber(found.price, wanted.price) ||
      (found.description ?? '') !== wanted.description
    ) {
      return 'conflict';
    }
    const { lines } = await this.services.recipes.getRecipe(found.id);
    if (lines.length === 0)
      return found.isAvailable ? 'conflict' : 'needs-recipe';
    const wantedLines = Object.entries(wanted.recipe);
    const same =
      lines.length === wantedLines.length &&
      wantedLines.every(([name, quantity]) =>
        lines.some(
          (line) =>
            key(line.name) === key(name) &&
            sameNumber(line.quantityPerDish, quantity),
        ),
      );
    if (!same) return 'conflict';
    return found.isAvailable ? 'complete' : 'needs-availability';
  }

  private async write(plan: SeedPlan): Promise<void> {
    const { tables, ingredients, menu, recipes, staff } = this.services;
    const { actor, requestId } = this;
    const { summary } = plan;

    for (const wanted of plan.ingredients) {
      await ingredients.create(
        await validated(CreateIngredientDto, { ...wanted }),
        actor,
        requestId,
      );
      summary.created.ingredients.push(wanted.name);
    }
    for (const wanted of plan.categories) {
      await menu.createCategory(
        await validated(CreateCategoryDto, { ...wanted }),
        actor,
        requestId,
      );
      summary.created.categories.push(wanted.name);
    }

    if (plan.dishes.length > 0 || plan.resume.some((r) => r.needsRecipe)) {
      const ingredientIds = new Map(
        (await ingredients.list()).map((row) => [key(row.name), row.id]),
      );
      const categoryIds = new Map(
        (await menu.listCategories()).map((row) => [key(row.name), row.id]),
      );
      const recipeLines = (wanted: DemoDish) =>
        Object.entries(wanted.recipe).map(([name, quantityPerDish]) => {
          const ingredientId = ingredientIds.get(key(name));
          if (ingredientId === undefined)
            throw new SeedRefusal(`Ingredient "${name}" is missing.`);
          return { ingredientId, quantityPerDish };
        });
      for (const resume of plan.resume.filter((r) => r.needsRecipe)) {
        await recipes.replaceRecipe(
          resume.id,
          await validated(ReplaceRecipeDto, {
            lines: recipeLines(resume.wanted),
          }),
          actor,
          requestId,
        );
      }
      for (const wanted of plan.dishes) {
        const categoryId = categoryIds.get(key(wanted.category));
        if (categoryId === undefined)
          throw new SeedRefusal(`Category "${wanted.category}" is missing.`);
        const lines = recipeLines(wanted);
        const body = {
          name: wanted.name,
          categoryId,
          price: wanted.price,
          description: wanted.description,
        };
        const item = await menu.createItem(
          await validated(CreateMenuItemDto, body),
          actor,
          requestId,
        );
        await recipes.replaceRecipe(
          item.id,
          await validated(ReplaceRecipeDto, { lines }),
          actor,
          requestId,
        );
        await menu.updateItem(
          item.id,
          await validated(UpdateMenuItemDto, { isAvailable: true }),
          actor,
          requestId,
        );
        summary.created.dishes.push(wanted.name);
      }
    }
    // Resumed dishes go on the menu only now, after their recipe exists (D1).
    for (const resume of plan.resume) {
      await menu.updateItem(
        resume.id,
        await validated(UpdateMenuItemDto, { isAvailable: true }),
        actor,
        requestId,
      );
      summary.resumed.push(resume.wanted.name);
    }

    for (const wanted of plan.tables) {
      // The returned one-time ordering link is deliberately discarded (never printed or stored).
      await tables.create(
        await validated(CreateTableDto, { ...wanted }),
        actor,
        requestId,
      );
      summary.created.tables.push(`Table ${String(wanted.number)}`);
    }
    for (const wanted of plan.staff) {
      // PENDING account; the returned setup link is discarded. Activation: owner issues a new link in the UI.
      await staff.create(
        await validated(CreateStaffDto, { ...wanted }),
        actor,
        requestId,
      );
      summary.created.staff.push(wanted.fullName);
    }
  }
}
