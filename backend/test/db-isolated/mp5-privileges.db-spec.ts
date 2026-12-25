/**
 * Maintenance Phase 5 (human-approved 2026-12-25, Gate 2): runtime privilege contract on restaurant_test.
 *
 * Runs as restaurant_app against restaurant_test only (identity asserted first). Requires the Maintenance Phase 5
 * migration to be applied (Gate 3); before that the negative probes fail by design.
 *
 * Every probe runs in its own BEGIN ... ROLLBACK and matches no row (WHERE false / SELECT ... WHERE false):
 * PostgreSQL checks privileges while planning, so a denied statement fails with SQLSTATE 42501 and an allowed one
 * succeeds with zero rows. Nothing is ever written. Negative probes accept exactly 42501, never any failure.
 */
import {
  MIGRATION_ROLE,
  RUNTIME_ROLE,
  comparePrivileges,
  ORDER_IMMUTABLE_COLUMNS,
  ORDER_LIFECYCLE_COLUMNS,
} from '../../scripts/db/privilege-contract.ts';
import { readSnapshotReadOnly } from '../../scripts/db/privilege-snapshot.ts';
import { createClient } from '../../scripts/db/identity.ts';
import { ISOLATED_DATABASE, isolatedUrl } from './isolated-db.ts';

type Client = ReturnType<typeof createClient>;

/** Runs one statement in its own rolled-back transaction; returns 'ok' or the SQLSTATE. */
async function probe(client: Client, sql: string): Promise<string> {
  await client.query('BEGIN');
  try {
    await client.query(sql);
    return 'ok';
  } catch (error: unknown) {
    return typeof error === 'object' && error !== null && 'code' in error
      ? String(error.code)
      : 'error';
  } finally {
    await client.query('ROLLBACK');
  }
}

describe('Maintenance Phase 5 runtime privileges (restaurant_test, rolled back, zero rows)', () => {
  let client: Client;

  beforeAll(async () => {
    client = createClient(isolatedUrl());
    await client.connect();
    const identity = await client.query<{ role: string; db: string }>(
      'SELECT current_user::text AS role, current_database()::text AS db',
    );
    const row = identity.rows.at(0);
    if (row?.role !== RUNTIME_ROLE || row.db !== ISOLATED_DATABASE) {
      throw new Error(
        'Refusing to run: not restaurant_app on restaurant_test.',
      );
    }
  }, 60_000);

  afterAll(async () => {
    await client.end();
  });

  it('restaurant_test matches the privilege contract exactly (catalog + effective privileges)', async () => {
    const snapshot = await readSnapshotReadOnly(
      isolatedUrl(),
      RUNTIME_ROLE,
      MIGRATION_ROLE,
      ISOLATED_DATABASE,
    );
    expect(
      comparePrivileges(snapshot, {
        owner: MIGRATION_ROLE,
        mode: 'provisioned',
      }),
    ).toEqual([]);
  });

  describe('denied with 42501', () => {
    const denied: [string, string][] = [
      // Master data is retired, never deleted (S-F06-1, S-F07-1, S-F09-1).
      ['DELETE restaurant_tables', 'DELETE FROM restaurant_tables WHERE false'],
      ['DELETE ingredients', 'DELETE FROM ingredients WHERE false'],
      ['DELETE menu_categories', 'DELETE FROM menu_categories WHERE false'],
      ['DELETE menu_items', 'DELETE FROM menu_items WHERE false'],
      // Financial and inventory records are append-only (S-F16-1, Gate E).
      ['UPDATE payments', 'UPDATE payments SET note = note WHERE false'],
      ['DELETE payments', 'DELETE FROM payments WHERE false'],
      [
        'UPDATE inventory_movements',
        'UPDATE inventory_movements SET reason = reason WHERE false',
      ],
      [
        'DELETE inventory_movements',
        'DELETE FROM inventory_movements WHERE false',
      ],
      // Order snapshots cannot be modified (S-MP5-2).
      [
        'UPDATE order_items',
        'UPDATE order_items SET quantity = quantity WHERE false',
      ],
      ['DELETE order_items', 'DELETE FROM order_items WHERE false'],
      [
        'UPDATE order_ingredient_requirements',
        'UPDATE order_ingredient_requirements SET required_quantity = required_quantity WHERE false',
      ],
      [
        'DELETE order_ingredient_requirements',
        'DELETE FROM order_ingredient_requirements WHERE false',
      ],
      // Orders are never deleted (S-MP5-1); recipe lines are replaced, never updated (D3).
      ['DELETE orders', 'DELETE FROM orders WHERE false'],
      [
        'UPDATE recipe_ingredients',
        'UPDATE recipe_ingredients SET quantity_per_dish = quantity_per_dish WHERE false',
      ],
      // No TRUNCATE anywhere, no history access, no DDL, no temporary objects. (Sequence UPDATE/setval is covered by
      // the contract check above: setval cannot be probed safely because sequence changes ignore ROLLBACK.)
      ['TRUNCATE payments', 'TRUNCATE payments'],
      ['TRUNCATE recipe_ingredients', 'TRUNCATE recipe_ingredients'],
      [
        'SELECT _prisma_migrations',
        'SELECT 1 FROM _prisma_migrations WHERE false',
      ],
      ['CREATE TABLE', 'CREATE TABLE public.mp5_probe (x int)'],
      ['CREATE TEMP TABLE', 'CREATE TEMP TABLE mp5_probe (x int)'],
      // Row locks need UPDATE: append-only tables cannot be locked FOR UPDATE.
      ['payments FOR UPDATE', 'SELECT 1 FROM payments WHERE false FOR UPDATE'],
    ];
    it.each(denied)('%s', async (_name, sql) => {
      expect(await probe(client, sql)).toBe('42501');
    });

    it.each(ORDER_IMMUTABLE_COLUMNS.map((column) => [column]))(
      'UPDATE orders.%s (immutable column)',
      async (column) => {
        expect(
          await probe(
            client,
            `UPDATE orders SET "${column}" = "${column}" WHERE false`,
          ),
        ).toBe('42501');
      },
    );

    it('a lifecycle update that also touches subtotal is denied as a whole', async () => {
      expect(
        await probe(
          client,
          "UPDATE orders SET status = 'PREPARING', subtotal = subtotal WHERE false",
        ),
      ).toBe('42501');
    });
  });

  describe('allowed (positive workflow probes)', () => {
    it('every order lifecycle column can be updated, each alone and all together (D2)', async () => {
      for (const column of ORDER_LIFECYCLE_COLUMNS) {
        expect(
          await probe(
            client,
            `UPDATE orders SET "${column}" = "${column}" WHERE false`,
          ),
          column,
        ).toBe('ok');
      }
      const all = ORDER_LIFECYCLE_COLUMNS.map((c) => `"${c}" = "${c}"`).join(
        ', ',
      );
      expect(await probe(client, `UPDATE orders SET ${all} WHERE false`)).toBe(
        'ok',
      );
    });

    it('the exact kitchen accept, ready, serve, cancel and payment-status updates are permitted', async () => {
      const updates = [
        "UPDATE orders SET status = 'PREPARING', accepted_by_id = NULL, accepted_at = now(), inventory_deducted_at = now(), version = version + 1, updated_at = now() WHERE false",
        "UPDATE orders SET status = 'READY', ready_by_id = NULL, ready_at = now(), version = version + 1, updated_at = now() WHERE false",
        "UPDATE orders SET status = 'SERVED', served_by_id = NULL, served_at = now(), version = version + 1, updated_at = now() WHERE false",
        "UPDATE orders SET status = 'CANCELLED', cancelled_by_id = NULL, cancelled_at = now(), cancel_reason = 'x', version = version + 1, updated_at = now() WHERE false",
        "UPDATE orders SET payment_status = 'PAID', version = version + 1, updated_at = now() WHERE false",
      ];
      for (const sql of updates)
        expect(await probe(client, sql), sql).toBe('ok');
    });

    it('recipe replacement (DELETE + INSERT on recipe_ingredients) and append-only INSERTs are permitted', async () => {
      const allowed = [
        'DELETE FROM recipe_ingredients WHERE false',
        'INSERT INTO recipe_ingredients (menu_item_id, ingredient_id, quantity_per_dish, updated_at) SELECT NULL, NULL, 1, now() WHERE false',
        'INSERT INTO payments (id) SELECT gen_random_uuid() WHERE false',
        'INSERT INTO inventory_movements (id) SELECT gen_random_uuid() WHERE false',
        'INSERT INTO order_items (id) SELECT gen_random_uuid() WHERE false',
        'INSERT INTO order_ingredient_requirements (order_id) SELECT NULL WHERE false',
      ];
      for (const sql of allowed)
        expect(await probe(client, sql), sql).toBe('ok');
    });

    it('master data and lifecycle records keep UPDATE (archive, deactivate, resolve, revoke) (D8)', async () => {
      const allowed = [
        'UPDATE restaurant_tables SET is_active = is_active WHERE false',
        'UPDATE ingredients SET is_archived = is_archived WHERE false',
        'UPDATE menu_categories SET is_active = is_active WHERE false',
        'UPDATE menu_items SET is_archived = is_archived WHERE false',
        'UPDATE users SET updated_at = updated_at WHERE false',
        'UPDATE staff_sessions SET revoked_at = revoked_at WHERE false',
        'UPDATE staff_setup_tokens SET used_at = used_at WHERE false',
        'UPDATE stock_alerts SET resolved_at = resolved_at WHERE false',
        'UPDATE image_uploads SET status = status WHERE false',
        'UPDATE image_cleanup SET done_at = done_at WHERE false',
        'UPDATE restaurant_settings SET logo_key = logo_key WHERE false',
      ];
      for (const sql of allowed)
        expect(await probe(client, sql), sql).toBe('ok');
    });

    it('every row lock the application takes still works (FOR UPDATE / FOR SHARE)', async () => {
      const locks = [
        'SELECT 1 FROM orders WHERE false FOR UPDATE',
        'SELECT 1 FROM ingredients WHERE false FOR UPDATE',
        'SELECT 1 FROM menu_items WHERE false FOR SHARE',
        'SELECT 1 FROM menu_categories WHERE false FOR SHARE',
        'SELECT 1 FROM restaurant_tables WHERE false FOR UPDATE',
        'SELECT 1 FROM users WHERE false FOR UPDATE',
        'SELECT 1 FROM image_cleanup WHERE false FOR UPDATE',
        'SELECT 1 FROM stock_alerts WHERE false FOR UPDATE',
      ];
      for (const sql of locks) expect(await probe(client, sql), sql).toBe('ok');
    });
  });
});
