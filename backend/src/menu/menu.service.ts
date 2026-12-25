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
import { InvalidNameError, normalizeName } from '../common/name-normalization.js';
import type { Prisma } from '../generated/prisma/client.js';
import { ImageUploadsService } from '../images/image-uploads.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isTransientDbError } from '../tables/tables.service.js';
import type {
  CreateCategoryDto,
  CreateMenuItemDto,
  ListMenuItemsQuery,
  UpdateCategoryDto,
  UpdateMenuItemDto,
} from './dto/menu.dto.js';
import {
  CATEGORY_NAME_MAX,
  CATEGORY_SELECT,
  type CategoryView,
  DESCRIPTION_MAX,
  ITEM_NAME_MAX,
  ITEM_SELECT,
  itemStatus,
  MAX_CATEGORIES,
  MAX_MENU_ITEMS,
  type MenuItemRow,
  type MenuItemView,
  type PublicMenuCategory,
  toCategoryView,
  toMenuItemView,
} from './menu.types.js';
import { parsePrice, PriceError, priceText } from './money.js';

export const CATEGORY_NOT_FOUND_MESSAGE = 'Category not found.';
export const ITEM_NOT_FOUND_MESSAGE = 'Dish not found.';
export const UNKNOWN_CATEGORY_MESSAGE = 'categoryId does not match an existing category.';
export const DUPLICATE_CATEGORY_MESSAGE = 'A category with this name already exists.';
export const DUPLICATE_ITEM_MESSAGE = 'A dish with this name already exists in this category.';
export const CATEGORY_LIMIT_MESSAGE = `The menu can have at most ${MAX_CATEGORIES} categories (including inactive ones).`;
export const ITEM_LIMIT_MESSAGE = `The menu can have at most ${MAX_MENU_ITEMS} dishes (including archived ones).`;
export const RECIPE_REQUIRED_MESSAGE = 'Add a recipe to this dish before putting it on the menu.';
export const ARCHIVED_UNAVAILABLE_MESSAGE = 'Archived dishes cannot be put on the menu. Unarchive the dish first.';
export const ARCHIVE_AND_AVAILABLE_MESSAGE = 'A dish cannot be archived and put on the menu in the same request.';
export const EMPTY_CATEGORY_UPDATE_MESSAGE = 'Provide at least one of name, sortOrder or isActive.';
export const EMPTY_ITEM_UPDATE_MESSAGE =
  'Provide at least one of name, categoryId, description, price, isAvailable or isArchived.';
export const DESCRIPTION_MESSAGE = `description must be at most ${DESCRIPTION_MAX} characters without control characters`;
export const SEARCH_MESSAGE = 'q must not contain control characters';
export const BUSY_MESSAGE = 'The menu is being updated by another request. Please try again.';

/** Transaction-scoped advisory locks serialising the application-level count limits (two-int key space). */
export const CATEGORY_CREATE_LOCK: readonly [number, number] = [20261217, 9];
export const ITEM_CREATE_LOCK: readonly [number, number] = [20261217, 10];
const CATEGORY_NAME_INDEX = 'menu_categories_name_key_key';
const ITEM_NAME_INDEX = 'menu_items_category_id_name_key_key';
const TX_OPTIONS = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 } as const;
const CONTROL_CHARACTERS = /\p{Cc}/u;

function name(raw: string, max: number, field: string): { name: string; nameKey: string } {
  try {
    return normalizeName(raw.normalize('NFC'), max);
  } catch (error: unknown) {
    if (error instanceof InvalidNameError) {
      throw new BadRequestException(`${field} must be 1-${max} characters without control characters`);
    }
    throw error;
  }
}

/** NFC, CRLF -> LF, trim; empty -> null; newlines allowed, other control characters rejected. */
export function normalizeDescription(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const text = raw.normalize('NFC').replace(/\r\n?/g, '\n').trim();
  if (text === '') return null;
  // Newlines are allowed; every other control character is rejected. Length counts code points (VARCHAR(n)).
  if (CONTROL_CHARACTERS.test(text.replaceAll('\n', '')) || Array.from(text).length > DESCRIPTION_MAX) {
    throw new BadRequestException(DESCRIPTION_MESSAGE);
  }
  return text;
}

function price(value: unknown) {
  try {
    return parsePrice(value);
  } catch (error: unknown) {
    if (error instanceof PriceError) throw new BadRequestException(error.message);
    throw error;
  }
}

function uniqueIndex(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || (error as { code?: unknown }).code !== 'P2002') return null;
  const meta = (error as { meta?: { driverAdapterError?: { cause?: { constraint?: { index?: unknown } } } } }).meta;
  const index = meta?.driverAdapterError?.cause?.constraint?.index;
  return typeof index === 'string' ? index : 'unknown';
}

function mapWriteError(error: unknown): unknown {
  const index = uniqueIndex(error);
  if (index === CATEGORY_NAME_INDEX) return new ConflictException(DUPLICATE_CATEGORY_MESSAGE);
  if (index === ITEM_NAME_INDEX) return new ConflictException(DUPLICATE_ITEM_MESSAGE);
  if (index !== null) return new Error('Unexpected unique constraint violation on the menu');
  if (isTransientDbError(error)) return new ServiceUnavailableException(BUSY_MESSAGE);
  return error;
}

interface LockedItem {
  category_id: string;
  is_available: boolean;
  is_archived: boolean;
}

/**
 * F09 menu categories and dishes (human-approved 2026-12-17, decisions D1-D5).
 *
 * - Creates run in one READ COMMITTED transaction with an advisory lock so the 50/500 limits hold under concurrency.
 * - Name uniqueness is enforced by the existing unique indexes (category globally, dish per category) -> 409.
 * - Dish updates lock the row (SELECT ... FOR UPDATE) and decide archive/availability against current data:
 *   D1 a dish goes on the menu only with at least one recipe ingredient (recipes arrive in F10) and never while
 *   archived; archiving always takes it off the menu; unarchiving leaves it off the menu.
 * - Concurrent edits of the same dish by two Owner sessions are last-write-wins for plain fields (single Owner;
 *   documented limitation).
 * Logging: action, actor id, target id, request id and changed field names only - never names, prices or text.
 */
@Injectable()
export class MenuService {
  private readonly logger = new Logger('Menu');

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly images?: ImageUploadsService,
  ) {}

  /** Maintenance Phase 3: image URL from the stored key (null when absent or image management is disabled). */
  private view(row: MenuItemRow): MenuItemView {
    return toMenuItemView(row, this.images?.publicUrl(row.imageKey) ?? null);
  }

  async listCategories(): Promise<CategoryView[]> {
    const [categories, items] = await Promise.all([
      this.prisma.menuCategory.findMany({
        select: CATEGORY_SELECT,
        orderBy: [{ sortOrder: 'asc' }, { nameKey: 'asc' }, { id: 'asc' }],
        take: MAX_CATEGORIES * 2,
      }),
      this.prisma.menuItem.findMany({
        select: { categoryId: true, isAvailable: true, isArchived: true },
        take: MAX_MENU_ITEMS * 2,
      }),
    ]);
    return categories.map((category) => {
      const own = items.filter((i) => i.categoryId === category.id && !i.isArchived);
      return toCategoryView(category, {
        itemCount: own.length,
        availableCount: own.filter((i) => i.isAvailable).length,
      });
    });
  }

  async createCategory(dto: CreateCategoryDto, actor: AuthenticatedStaff, requestId?: string): Promise<CategoryView> {
    const normalized = name(dto.name, CATEGORY_NAME_MAX, 'name');
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CATEGORY_CREATE_LOCK[0]}::int4, ${CATEGORY_CREATE_LOCK[1]}::int4)`;
        const count = await tx.menuCategory.count();
        if (count >= MAX_CATEGORIES) throw new ConflictException(CATEGORY_LIMIT_MESSAGE);
        return tx.menuCategory.create({
          data: { ...normalized, sortOrder: dto.sortOrder ?? Math.min(count, 999) },
          select: CATEGORY_SELECT,
        });
      }, TX_OPTIONS);
      this.audit('menu_category_created', actor, row.id, requestId);
      return toCategoryView(row, { itemCount: 0, availableCount: 0 });
    } catch (error: unknown) {
      throw mapWriteError(error);
    }
  }

  async updateCategory(
    id: string,
    dto: UpdateCategoryDto,
    actor: AuthenticatedStaff,
    requestId?: string,
  ): Promise<CategoryView> {
    if (dto.name === undefined && dto.sortOrder === undefined && dto.isActive === undefined) {
      throw new BadRequestException(EMPTY_CATEGORY_UPDATE_MESSAGE);
    }
    const normalized = dto.name === undefined ? undefined : name(dto.name, CATEGORY_NAME_MAX, 'name');
    try {
      const current = await this.prisma.menuCategory.findUnique({ where: { id }, select: CATEGORY_SELECT });
      if (current === null) throw new NotFoundException(CATEGORY_NOT_FOUND_MESSAGE);
      const data: Prisma.MenuCategoryUpdateInput = {};
      const changed: string[] = [];
      if (normalized !== undefined && normalized.name !== current.name) {
        Object.assign(data, normalized);
        changed.push('name');
      }
      if (dto.sortOrder !== undefined && dto.sortOrder !== current.sortOrder) {
        data.sortOrder = dto.sortOrder;
        changed.push('sortOrder');
      }
      if (dto.isActive !== undefined && dto.isActive !== current.isActive) {
        data.isActive = dto.isActive;
        changed.push('isActive');
      }
      if (changed.length > 0) {
        await this.prisma.menuCategory.update({ where: { id }, data, select: { id: true } });
        this.audit('menu_category_updated', actor, id, requestId, `fields=${changed.join(',')}`);
      }
      const view = (await this.listCategories()).find((c) => c.id === id);
      if (view === undefined) throw new NotFoundException(CATEGORY_NOT_FOUND_MESSAGE);
      return view;
    } catch (error: unknown) {
      throw mapWriteError(error);
    }
  }

  async listItems(query: ListMenuItemsQuery): Promise<MenuItemView[]> {
    let searchKey: string | undefined;
    if (query.q !== undefined && query.q.trim() !== '') {
      try {
        searchKey = normalizeName(query.q.normalize('NFC'), ITEM_NAME_MAX).nameKey;
      } catch (error: unknown) {
        if (error instanceof InvalidNameError) throw new BadRequestException(SEARCH_MESSAGE);
        throw error;
      }
    }
    const rows = await this.prisma.menuItem.findMany({
      ...(query.categoryId === undefined ? {} : { where: { categoryId: query.categoryId } }),
      select: ITEM_SELECT,
      orderBy: [{ nameKey: 'asc' }, { id: 'asc' }],
      take: MAX_MENU_ITEMS * 2,
    });
    return rows
      .filter((row) => query.status === undefined || itemStatus(row) === query.status)
      .filter((row) => searchKey === undefined || row.nameKey.includes(searchKey))
      .map((row) => this.view(row));
  }

  async createItem(dto: CreateMenuItemDto, actor: AuthenticatedStaff, requestId?: string): Promise<MenuItemView> {
    const normalized = name(dto.name, ITEM_NAME_MAX, 'name');
    const description = normalizeDescription(dto.description);
    const parsed = price(dto.price);
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ITEM_CREATE_LOCK[0]}::int4, ${ITEM_CREATE_LOCK[1]}::int4)`;
        if ((await tx.menuItem.count()) >= MAX_MENU_ITEMS) throw new ConflictException(ITEM_LIMIT_MESSAGE);
        const category = await tx.menuCategory.findUnique({ where: { id: dto.categoryId }, select: { id: true } });
        if (category === null) throw new BadRequestException(UNKNOWN_CATEGORY_MESSAGE);
        // isAvailable is never set here: it keeps the schema default (false) - D1.
        return tx.menuItem.create({
          data: { ...normalized, categoryId: dto.categoryId, description, price: parsed.text },
          select: ITEM_SELECT,
        });
      }, TX_OPTIONS);
      this.audit('menu_item_created', actor, row.id, requestId);
      return this.view(row);
    } catch (error: unknown) {
      throw mapWriteError(error);
    }
  }

  async updateItem(
    id: string,
    dto: UpdateMenuItemDto,
    actor: AuthenticatedStaff,
    requestId?: string,
  ): Promise<MenuItemView> {
    if (
      dto.name === undefined &&
      dto.categoryId === undefined &&
      dto.description === undefined &&
      dto.price === undefined &&
      dto.isAvailable === undefined &&
      dto.isArchived === undefined
    ) {
      throw new BadRequestException(EMPTY_ITEM_UPDATE_MESSAGE);
    }
    if (dto.isArchived === true && dto.isAvailable === true) {
      throw new BadRequestException(ARCHIVE_AND_AVAILABLE_MESSAGE);
    }
    const normalized = dto.name === undefined ? undefined : name(dto.name, ITEM_NAME_MAX, 'name');
    const description = dto.description === undefined ? undefined : normalizeDescription(dto.description);
    const parsed = dto.price === undefined ? undefined : price(dto.price);
    try {
      const { row, changed } = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
        const locked = (
          await tx.$queryRaw<LockedItem[]>`
            SELECT category_id::text AS category_id, is_available, is_archived
              FROM menu_items WHERE id = ${id}::uuid FOR UPDATE`
        )[0];
        if (locked === undefined) throw new NotFoundException(ITEM_NOT_FOUND_MESSAGE);
        const current = await tx.menuItem.findUniqueOrThrow({ where: { id }, select: ITEM_SELECT });

        const data: Prisma.MenuItemUncheckedUpdateInput = {};
        const changed: string[] = [];
        if (normalized !== undefined && normalized.name !== current.name) {
          Object.assign(data, normalized);
          changed.push('name');
        }
        if (dto.categoryId !== undefined && dto.categoryId !== locked.category_id) {
          const category = await tx.menuCategory.findUnique({ where: { id: dto.categoryId }, select: { id: true } });
          if (category === null) throw new BadRequestException(UNKNOWN_CATEGORY_MESSAGE);
          data.categoryId = dto.categoryId;
          changed.push('categoryId');
        }
        if (description !== undefined && description !== current.description) {
          data.description = description;
          changed.push('description');
        }
        if (parsed !== undefined && parsed.text !== priceText(current.price)) {
          data.price = parsed.text;
          changed.push('price');
        }

        const archived = dto.isArchived ?? locked.is_archived;
        if (dto.isArchived !== undefined && dto.isArchived !== locked.is_archived) {
          data.isArchived = dto.isArchived;
          changed.push('isArchived');
          if (dto.isArchived && locked.is_available) {
            data.isAvailable = false;
            changed.push('isAvailable');
          }
        }
        if (dto.isAvailable !== undefined && dto.isAvailable !== locked.is_available && !archived) {
          if (dto.isAvailable && (await tx.recipeIngredient.count({ where: { menuItemId: id } })) === 0) {
            throw new ConflictException(RECIPE_REQUIRED_MESSAGE);
          }
          data.isAvailable = dto.isAvailable;
          changed.push('isAvailable');
        } else if (dto.isAvailable === true && archived) {
          throw new ConflictException(ARCHIVED_UNAVAILABLE_MESSAGE);
        }

        if (changed.length > 0) await tx.menuItem.update({ where: { id }, data, select: { id: true } });
        const row = await tx.menuItem.findUniqueOrThrow({ where: { id }, select: ITEM_SELECT });
        return { row, changed };
      }, TX_OPTIONS);
      if (changed.length > 0) this.audit('menu_item_updated', actor, id, requestId, `fields=${changed.join(',')}`);
      return this.view(row);
    } catch (error: unknown) {
      throw mapWriteError(error);
    }
  }

  /** Public customer menu: active categories with available, non-archived dishes; empty categories omitted. */
  async publicMenu(): Promise<PublicMenuCategory[]> {
    const [categories, items] = await Promise.all([
      this.prisma.menuCategory.findMany({
        where: { isActive: true },
        select: { id: true, name: true },
        orderBy: [{ sortOrder: 'asc' }, { nameKey: 'asc' }, { id: 'asc' }],
        take: MAX_CATEGORIES * 2,
      }),
      this.prisma.menuItem.findMany({
        where: { isAvailable: true, isArchived: false },
        select: { id: true, categoryId: true, name: true, description: true, price: true, imageKey: true },
        orderBy: [{ nameKey: 'asc' }, { id: 'asc' }],
        take: MAX_MENU_ITEMS * 2,
      }),
    ]);
    return categories
      .map((category) => ({
        id: category.id,
        name: category.name,
        items: items
          .filter((item) => item.categoryId === category.id)
          .map((item) => ({
            id: item.id,
            name: item.name,
            description: item.description,
            price: priceText(item.price),
            imageUrl: this.images?.publicUrl(item.imageKey) ?? null,
          })),
      }))
      .filter((category) => category.items.length > 0);
  }

  private audit(action: string, actor: AuthenticatedStaff, targetId: string, requestId?: string, detail = ''): void {
    this.logger.log(
      `${action} actor=${actor.id} target=${targetId}${detail ? ` ${detail}` : ''} [${requestId ?? '-'}]`,
    );
  }
}
