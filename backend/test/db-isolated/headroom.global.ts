/**
 * Maintenance Phase 5 (B1): read-only preflight (Vitest globalSetup) of the normal isolated suite. Before any spec
 * runs it verifies the connection identity (restaurant_app @ restaurant_test) and that the limits which count
 * inactive and archived rows leave enough room for the suite. Since the runtime role cannot DELETE these rows, a
 * database filled by the capacity suite (or by many earlier runs) is refused here with one clear message instead of
 * failing later in an unrelated spec. Only SELECT count(*) is executed.
 */
import { createClient } from '../../scripts/db/identity.ts';
import { MAX_INGREDIENTS } from '../../src/ingredients/ingredients.types.js';
import { MAX_CATEGORIES, MAX_MENU_ITEMS } from '../../src/menu/menu.types.js';
import { MAX_TABLES } from '../../src/tables/tables.types.js';
import { ISOLATED_DATABASE, isolatedUrl } from './isolated-db.ts';

/** Free slots the normal suite needs (F06 refuses below 20 free tables, F07 needs 50 ingredients, F09 6 categories). */
export const REQUIRED_HEADROOM = { restaurant_tables: 25, ingredients: 100, menu_categories: 12, menu_items: 60 } as const;
const LIMITS = {
  restaurant_tables: MAX_TABLES,
  ingredients: MAX_INGREDIENTS,
  menu_categories: MAX_CATEGORIES,
  menu_items: MAX_MENU_ITEMS,
} as const;

export default async function setup(): Promise<void> {
  const client = createClient(isolatedUrl());
  await client.connect();
  try {
    const identity = await client.query<{ role: string; db: string }>(
      'SELECT current_user::text AS role, current_database()::text AS db',
    );
    const row = identity.rows.at(0);
    if (row?.role !== 'restaurant_app' || row.db !== ISOLATED_DATABASE) {
      throw new Error('Refusing to run: the isolated suite must connect as restaurant_app to restaurant_test.');
    }
    const counts = await client.query<Record<keyof typeof LIMITS, number>>(
      `SELECT (SELECT count(*) FROM restaurant_tables)::int AS restaurant_tables,
              (SELECT count(*) FROM ingredients)::int AS ingredients,
              (SELECT count(*) FROM menu_categories)::int AS menu_categories,
              (SELECT count(*) FROM menu_items)::int AS menu_items`,
    );
    const current = counts.rows.at(0);
    if (!current) throw new Error('Refusing to run: capacity preflight returned no row.');
    const short = (Object.keys(LIMITS) as (keyof typeof LIMITS)[]).filter(
      (table) => LIMITS[table] - current[table] < REQUIRED_HEADROOM[table],
    );
    if (short.length > 0) {
      throw new Error(
        `Refusing to run: not enough free capacity in ${short.join(', ')}; restaurant_test must be refreshed ` +
          '(guarded owner procedure, Maintenance Phase 5) before the isolated suite runs again.',
      );
    }
  } finally {
    await client.end();
  }
}
