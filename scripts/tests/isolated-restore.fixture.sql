-- Invented rows for isolated-restore.test.sh. No real person, order or credential.
BEGIN;
INSERT INTO users (id, full_name, email, password_hash, role, is_active, activated_at, updated_at) VALUES
  ('00000000-0000-7000-8000-000000000001', 'Test Owner', 'owner@example.test', 'invented-hash', 'OWNER', true, now(), now()),
  ('00000000-0000-7000-8000-000000000002', 'Test Küche ''"\', 'kitchen@example.test', 'invented-hash', 'KITCHEN_STAFF', true, now(), now()),
  ('00000000-0000-7000-8000-000000000003', 'ٹیسٹ ویٹر', 'waiter@example.test', NULL, 'WAITER', false, NULL, now());
INSERT INTO restaurant_tables (id, number, label, updated_at) VALUES ('00000000-0000-7000-8000-000000000011', 1, NULL, now());
INSERT INTO menu_categories (id, name, name_key, updated_at) VALUES ('00000000-0000-7000-8000-000000000021', 'Mains', 'mains', now());
INSERT INTO menu_items (id, category_id, name, name_key, description, price, is_available, updated_at) VALUES
  ('00000000-0000-7000-8000-000000000031', '00000000-0000-7000-8000-000000000021', 'Biryani', 'biryani', E'two\nlines\tand tab', 500.00, true, now());
INSERT INTO ingredients (id, name, name_key, unit, stock_quantity, minimum_stock, updated_at, stock_version) VALUES
  ('00000000-0000-7000-8000-000000000041', 'Rice', 'rice', 'G', 600.000, 1000.000, now(), 3);
INSERT INTO recipe_ingredients (menu_item_id, ingredient_id, quantity_per_dish, updated_at) VALUES
  ('00000000-0000-7000-8000-000000000031', '00000000-0000-7000-8000-000000000041', 200.000, now());
INSERT INTO orders (id, table_id, status, payment_status, tracking_token_hash, subtotal, accepted_by_id, accepted_at, ready_by_id, ready_at,
  served_by_id, served_at, inventory_deducted_at, version, updated_at)
SELECT format('00000000-0000-7000-8000-00000000005%s', n)::uuid, '00000000-0000-7000-8000-000000000011', 'SERVED', 'PAID', repeat(n::text, 64), 500.00,
  '00000000-0000-7000-8000-000000000002', now(), '00000000-0000-7000-8000-000000000002', now(), '00000000-0000-7000-8000-000000000001', now(), now(), 3, now()
FROM generate_series(1, 2) AS n;
INSERT INTO orders (id, table_id, tracking_token_hash, subtotal, updated_at) VALUES
  ('00000000-0000-7000-8000-000000000053', '00000000-0000-7000-8000-000000000011', repeat('3', 64), 500.00, now());
INSERT INTO order_items (id, order_id, menu_item_id, name_snapshot, unit_price_snapshot, quantity)
SELECT gen_random_uuid(), id, '00000000-0000-7000-8000-000000000031', 'Biryani', 500.00, 1 FROM orders;
INSERT INTO order_ingredient_requirements (order_id, ingredient_id, required_quantity)
SELECT id, '00000000-0000-7000-8000-000000000041', 200.000 FROM orders;
INSERT INTO inventory_movements (id, ingredient_id, order_id, type, quantity_delta, balance_after, actor_id)
SELECT gen_random_uuid(), '00000000-0000-7000-8000-000000000041', id, 'STOCK_OUT', -200.000, 1000.000 - 200.000 * order_number, '00000000-0000-7000-8000-000000000002'
FROM orders WHERE status = 'SERVED';
INSERT INTO payments (id, order_id, subtotal, discount_amount, total_amount, recorded_by_id)
SELECT gen_random_uuid(), id, 500.00, CASE order_number WHEN 2 THEN 50.00 ELSE 0 END, CASE order_number WHEN 2 THEN 450.00 ELSE 500.00 END, '00000000-0000-7000-8000-000000000001'
FROM orders WHERE status = 'SERVED';
INSERT INTO stock_alerts (id, ingredient_id, open_key, severity) VALUES
  (gen_random_uuid(), '00000000-0000-7000-8000-000000000041', '00000000-0000-7000-8000-000000000041', 'LOW_STOCK');
COMMIT;
