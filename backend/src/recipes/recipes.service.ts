import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import {
  decimalToThousandths,
  fromThousandths,
  type IngredientUnit,
  QUANTITY_PATTERN,
  toThousandths,
} from '../ingredients/quantity.js';
import { ITEM_SELECT, type MenuItemView, toMenuItemView } from '../menu/menu.types.js';
import { ImageUploadsService } from '../images/image-uploads.service.js';
import { ITEM_NOT_FOUND_MESSAGE } from '../menu/menu.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isTransientDbError } from '../tables/tables.service.js';
import type { ReplaceRecipeDto } from './dto/recipe.dto.js';
import {
  RECIPE_LINE_SELECT,
  RECIPE_QUANTITY_MAX_THOUSANDTHS,
  RECIPE_QUANTITY_MIN_THOUSANDTHS,
  type RecipeView,
  toRecipeView,
} from './recipes.types.js';

export const DUPLICATE_LINE_MESSAGE = 'Each ingredient can appear only once in a recipe.';
export const UNKNOWN_INGREDIENT_MESSAGE = 'One or more ingredients do not exist.';
export const ARCHIVED_INGREDIENT_MESSAGE = 'Archived ingredients cannot be used in a recipe. Unarchive them first.';
export const BUSY_MESSAGE = 'This recipe is being updated by another request. Please try again.';
export const quantityMessage = (index: number): string =>
  `lines[${String(index)}].quantityPerDish must be a decimal string from 0.001 to 100000 with at most 3 decimal places.`;
export const wholeNumberMessage = (index: number): string =>
  `lines[${String(index)}].quantityPerDish must be a whole number because the ingredient is counted in pieces (PCS).`;

const TX_OPTIONS = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 } as const;

interface LockedDish {
  is_available: boolean;
}

interface LockedIngredient {
  id: string;
  unit: IngredientUnit;
  is_archived: boolean;
}

interface ParsedLine {
  ingredientId: string;
  thousandths: bigint;
}

export interface ReplaceRecipeResult {
  recipe: RecipeView;
  item: MenuItemView;
  /** D3: true when an empty recipe took an available dish off the menu in this request. */
  takenOffMenu: boolean;
}

/** Shape-level validation that needs no database: duplicates and the D2 range (unit checks follow under lock). */
function parseLines(dto: ReplaceRecipeDto): ParsedLine[] {
  const seen = new Set<string>();
  return dto.lines.map((line, index) => {
    const ingredientId = line.ingredientId.toLowerCase();
    if (seen.has(ingredientId)) throw new BadRequestException(DUPLICATE_LINE_MESSAGE);
    seen.add(ingredientId);
    if (!QUANTITY_PATTERN.test(line.quantityPerDish)) throw new BadRequestException(quantityMessage(index));
    const thousandths = toThousandths(line.quantityPerDish);
    if (thousandths < RECIPE_QUANTITY_MIN_THOUSANDTHS || thousandths > RECIPE_QUANTITY_MAX_THOUSANDTHS) {
      throw new BadRequestException(quantityMessage(index));
    }
    return { ingredientId, thousandths };
  });
}

function sameRecipe(current: { ingredientId: string; quantityPerDish: unknown }[], next: ParsedLine[]): boolean {
  if (current.length !== next.length) return false;
  const byId = new Map(next.map((line) => [line.ingredientId, line.thousandths]));
  return current.every(
    (row) => byId.get(row.ingredientId) === decimalToThousandths(row.quantityPerDish as { toFixed(d: number): string }),
  );
}

/**
 * F10 recipe ingredient mapping (human-approved 2026-12-20, decisions D1-D5).
 *
 * PUT replaces the whole recipe in ONE READ COMMITTED transaction:
 *   1. the dish row is locked FOR UPDATE - serialises with F09 publish/archive (which count recipe lines under the
 *      same lock) and with concurrent recipe saves (D5: last write wins, never a mix of two saves);
 *   2. the referenced ingredient rows are locked FOR SHARE in id order - conflicts with the F07 ingredient update lock
 *      (FOR UPDATE), so an ingredient can never be archived or change unit while it is being added to a recipe;
 *   3. existence, archive state and the unit rule (PCS whole numbers) are checked against the locked rows;
 *   4. old lines are deleted and new lines inserted; D3: an empty recipe takes an available dish off the menu.
 * Identical recipes are a no-op. Logs carry actor, dish id, line count and request id only (no names or quantities).
 */
@Injectable()
export class RecipesService {
  private readonly logger = new Logger('Recipes');

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly images?: ImageUploadsService,
  ) {}

  async getRecipe(menuItemId: string): Promise<RecipeView> {
    const dish = await this.prisma.menuItem.findUnique({ where: { id: menuItemId }, select: { id: true } });
    if (dish === null) throw new NotFoundException(ITEM_NOT_FOUND_MESSAGE);
    const rows = await this.prisma.recipeIngredient.findMany({
      where: { menuItemId },
      select: RECIPE_LINE_SELECT,
    });
    return toRecipeView(menuItemId, rows);
  }

  async replaceRecipe(
    menuItemId: string,
    dto: ReplaceRecipeDto,
    actor: AuthenticatedStaff,
    requestId?: string,
  ): Promise<ReplaceRecipeResult> {
    const lines = parseLines(dto);
    try {
      const result = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
        const dish = (
          await tx.$queryRaw<LockedDish[]>`
            SELECT is_available FROM menu_items WHERE id = ${menuItemId}::uuid FOR UPDATE`
        )[0];
        if (dish === undefined) throw new NotFoundException(ITEM_NOT_FOUND_MESSAGE);

        const ids = lines.map((line) => line.ingredientId).sort();
        const locked =
          ids.length === 0
            ? []
            : await tx.$queryRaw<LockedIngredient[]>`
                SELECT id::text AS id, unit::text AS unit, is_archived
                  FROM ingredients WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR SHARE`;
        const byId = new Map(locked.map((row) => [row.id, row]));
        if (byId.size !== ids.length) throw new BadRequestException(UNKNOWN_INGREDIENT_MESSAGE);
        if (locked.some((row) => row.is_archived)) throw new ConflictException(ARCHIVED_INGREDIENT_MESSAGE);
        lines.forEach((line, index) => {
          if (byId.get(line.ingredientId)?.unit === 'PCS' && line.thousandths % 1000n !== 0n) {
            throw new BadRequestException(wholeNumberMessage(index));
          }
        });

        const current = await tx.recipeIngredient.findMany({
          where: { menuItemId },
          select: { ingredientId: true, quantityPerDish: true },
        });
        const takenOffMenu = lines.length === 0 && dish.is_available;
        const changed = !sameRecipe(current, lines);
        if (changed) {
          await tx.recipeIngredient.deleteMany({ where: { menuItemId } });
          if (lines.length > 0) {
            await tx.recipeIngredient.createMany({
              data: lines.map((line) => ({
                menuItemId,
                ingredientId: line.ingredientId,
                quantityPerDish: fromThousandths(line.thousandths),
              })),
            });
          }
        }
        if (takenOffMenu) {
          await tx.menuItem.update({ where: { id: menuItemId }, data: { isAvailable: false }, select: { id: true } });
        }
        const rows = await tx.recipeIngredient.findMany({ where: { menuItemId }, select: RECIPE_LINE_SELECT });
        const item = await tx.menuItem.findUniqueOrThrow({ where: { id: menuItemId }, select: ITEM_SELECT });
        return { recipe: toRecipeView(menuItemId, rows), item: toMenuItemView(item, this.images?.publicUrl(item.imageKey) ?? null), takenOffMenu, changed };
      }, TX_OPTIONS);
      if (result.changed || result.takenOffMenu) {
        this.logger.log(
          `recipe_replaced actor=${actor.id} target=${menuItemId} lines=${String(lines.length)}` +
            `${result.takenOffMenu ? ' taken_off_menu=true' : ''} [${requestId ?? '-'}]`,
        );
      }
      return { recipe: result.recipe, item: result.item, takenOffMenu: result.takenOffMenu };
    } catch (error: unknown) {
      if (isTransientDbError(error)) throw new ServiceUnavailableException(BUSY_MESSAGE);
      throw error;
    }
  }
}
