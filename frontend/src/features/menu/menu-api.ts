import { ApiError, apiGet, apiPatch, apiPost } from '../../lib/api-client';
import { parseImageUrl } from '../images/image-url';

export type ItemStatus = 'draft' | 'available' | 'archived';

/** Contract of /api/v1/menu/categories (OWNER only). */
export interface MenuCategory {
  id: string;
  name: string;
  sortOrder: number;
  isActive: boolean;
  itemCount: number;
  availableCount: number;
  createdAt: string;
  updatedAt: string;
}

/** Contract of /api/v1/menu-items (OWNER only). Recipe contents are never included (F10). */
export interface MenuItem {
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
  createdAt: string;
  updatedAt: string;
  /** Maintenance Phase 3: published dish image, or null. */
  imageUrl: string | null;
}

export interface NewCategory {
  name: string;
  sortOrder?: number;
}
export type CategoryChanges = Partial<{ name: string; sortOrder: number; isActive: boolean }>;
export interface NewMenuItem {
  name: string;
  categoryId: string;
  price: string;
  description?: string;
}
export type MenuItemChanges = Partial<{
  name: string;
  categoryId: string;
  price: string;
  description: string | null;
  isAvailable: boolean;
  isArchived: boolean;
}>;

const STATUSES: readonly string[] = ['draft', 'available', 'archived'];
const PRICE = /^\d+\.\d{2}$/;
const unexpected = () => new ApiError('Unexpected response from the server.', null);

function parseCategory(value: unknown): MenuCategory {
  if (typeof value !== 'object' || value === null) throw unexpected();
  const { id, name, sortOrder, isActive, itemCount, availableCount, createdAt, updatedAt } = value as Record<
    string,
    unknown
  >;
  if (
    typeof id !== 'string' ||
    typeof name !== 'string' ||
    typeof sortOrder !== 'number' ||
    typeof isActive !== 'boolean' ||
    typeof itemCount !== 'number' ||
    typeof availableCount !== 'number' ||
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string'
  ) {
    throw unexpected();
  }
  return { id, name, sortOrder, isActive, itemCount, availableCount, createdAt, updatedAt };
}

function parseItem(value: unknown): MenuItem {
  if (typeof value !== 'object' || value === null) throw unexpected();
  const v = value as Record<string, unknown>;
  const { id, categoryId, categoryName, name, description, price, isAvailable, isArchived, hasRecipe, status } = v;
  const { createdAt, updatedAt } = v;
  if (
    typeof id !== 'string' ||
    typeof categoryId !== 'string' ||
    typeof categoryName !== 'string' ||
    typeof name !== 'string' ||
    (description !== null && typeof description !== 'string') ||
    typeof price !== 'string' ||
    !PRICE.test(price) ||
    typeof isAvailable !== 'boolean' ||
    typeof isArchived !== 'boolean' ||
    typeof hasRecipe !== 'boolean' ||
    typeof status !== 'string' ||
    !STATUSES.includes(status) ||
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string'
  ) {
    throw unexpected();
  }
  return {
    id,
    categoryId,
    categoryName,
    name,
    description,
    price,
    isAvailable,
    isArchived,
    hasRecipe,
    status: status as ItemStatus,
    createdAt,
    updatedAt,
    imageUrl: parseImageUrl(v['imageUrl']),
  };
}

export async function fetchCategories(signal?: AbortSignal): Promise<MenuCategory[]> {
  const body = await apiGet<{ categories?: unknown }>('/menu/categories', { signal });
  if (!Array.isArray(body.categories)) throw unexpected();
  return body.categories.map(parseCategory);
}

export async function createCategory(input: NewCategory): Promise<MenuCategory> {
  return parseCategory((await apiPost<{ category?: unknown }>('/menu/categories', input)).category);
}

export async function updateCategory(id: string, changes: CategoryChanges): Promise<MenuCategory> {
  return parseCategory(
    (await apiPatch<{ category?: unknown }>(`/menu/categories/${encodeURIComponent(id)}`, changes)).category,
  );
}

export async function fetchMenuItems(signal?: AbortSignal): Promise<MenuItem[]> {
  const body = await apiGet<{ items?: unknown }>('/menu-items', { signal });
  if (!Array.isArray(body.items)) throw unexpected();
  return body.items.map(parseItem);
}

export async function createMenuItem(input: NewMenuItem): Promise<MenuItem> {
  return parseItem((await apiPost<{ item?: unknown }>('/menu-items', input)).item);
}

export async function updateMenuItem(id: string, changes: MenuItemChanges): Promise<MenuItem> {
  return parseItem((await apiPatch<{ item?: unknown }>(`/menu-items/${encodeURIComponent(id)}`, changes)).item);
}

export const STATUS_LABEL: Record<ItemStatus, string> = {
  draft: 'Draft',
  available: 'On menu',
  archived: 'Archived',
};

/** Same normalisation as the server's names (NFC, trim, collapse spaces) for client-side checks. */
export function normalizeNameInput(raw: string): string {
  return raw.normalize('NFC').trim().replace(/\s+/g, ' ');
}
