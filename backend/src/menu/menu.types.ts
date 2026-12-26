import type { Prisma } from '../generated/prisma/client.js';
import { priceText } from './money.js';

/** Decision D5 (human-approved 2026-12-17): application-level limits (archived dishes / inactive categories count). */
export const MAX_CATEGORIES = 50;
export const MAX_MENU_ITEMS = 500;
export const CATEGORY_NAME_MAX = 80;
export const ITEM_NAME_MAX = 120;
export const DESCRIPTION_MAX = 500;
export const SORT_ORDER_MAX = 999;
export const ITEM_STATUSES = ['draft', 'available', 'archived'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

/** Owner view of a category. */
export interface CategoryView {
  id: string;
  name: string;
  sortOrder: number;
  isActive: boolean;
  /** Non-archived dishes in this category. */
  itemCount: number;
  /** Dishes currently available (on the public menu when the category is active). */
  availableCount: number;
  createdAt: string;
  updatedAt: string;
}

export const CATEGORY_SELECT = {
  id: true,
  name: true,
  sortOrder: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.MenuCategorySelect;

export interface CategoryRow {
  id: string;
  name: string;
  sortOrder: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export function toCategoryView(row: CategoryRow, counts: { itemCount: number; availableCount: number }): CategoryView {
  return {
    id: row.id,
    name: row.name,
    sortOrder: row.sortOrder,
    isActive: row.isActive,
    itemCount: counts.itemCount,
    availableCount: counts.availableCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Owner view of a dish. Recipe CONTENTS are never included (F10 owns them); only whether one exists. */
export interface MenuItemView {
  id: string;
  categoryId: string;
  categoryName: string;
  name: string;
  description: string | null;
  /** Canonical "N.dd" (Rs). */
  price: string;
  isAvailable: boolean;
  isArchived: boolean;
  hasRecipe: boolean;
  status: ItemStatus;
  /** Maintenance Phase 3: published dish image (public bucket), or null for the placeholder. */
  imageUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export const ITEM_SELECT = {
  id: true,
  categoryId: true,
  name: true,
  nameKey: true,
  description: true,
  price: true,
  isAvailable: true,
  isArchived: true,
  imageKey: true,
  createdAt: true,
  updatedAt: true,
  category: { select: { name: true } },
  _count: { select: { recipeIngredients: true } },
} as const satisfies Prisma.MenuItemSelect;

export interface MenuItemRow {
  id: string;
  categoryId: string;
  name: string;
  nameKey: string;
  description: string | null;
  price: { toFixed(digits: number): string } | string;
  isAvailable: boolean;
  isArchived: boolean;
  imageKey?: string | null;
  createdAt: Date;
  updatedAt: Date;
  category: { name: string };
  _count: { recipeIngredients: number };
}

export function itemStatus(row: { isAvailable: boolean; isArchived: boolean }): ItemStatus {
  if (row.isArchived) return 'archived';
  return row.isAvailable ? 'available' : 'draft';
}

export function toMenuItemView(row: MenuItemRow, imageUrl: string | null = null): MenuItemView {
  return {
    id: row.id,
    categoryId: row.categoryId,
    categoryName: row.category.name,
    name: row.name,
    description: row.description,
    price: priceText(row.price),
    isAvailable: row.isAvailable,
    isArchived: row.isArchived,
    hasRecipe: row._count.recipeIngredients > 0,
    status: itemStatus(row),
    imageUrl,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * PUBLIC (unauthenticated) menu contract - an explicit allowlist. Never add stock, recipe, cost, availability flags,
 * archive state, timestamps or internal keys here.
 */
export interface PublicMenuItem {
  id: string;
  name: string;
  description: string | null;
  price: string;
  /** Maintenance Phase 3: published dish image URL (public bucket) or null. */
  imageUrl: string | null;
}

export interface PublicMenuCategory {
  id: string;
  name: string;
  items: PublicMenuItem[];
}
