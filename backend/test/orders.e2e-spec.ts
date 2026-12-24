/**
 * F11 guest ordering e2e: the real AppModule (global throttling, Origin/CSRF, session auth with @Public, ValidationPipe
 * incl. nested whitelisting, exception filter) with an in-memory database fake. No database or credentials are needed.
 * Real PostgreSQL behaviour is covered by test/db-isolated/f11-orders.db-spec.ts (separate approval).
 */
import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { PLACE_ORDER_THROTTLE, VERIFY_TABLE_THROTTLE } from '../src/orders/orders.controller.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { createFakeOrderDb, type FakeOrderDb, fakeOrderTable } from './support/fake-order-db.js';

const ORIGIN = 'http://localhost:5173';
const CAT = '0190b000-0000-7000-8000-0000000000c1';
const PIZZA = '0190b000-0000-7000-8000-0000000000d1';
const KARAHI = '0190b000-0000-7000-8000-0000000000d2';
const DRAFT = '0190b000-0000-7000-8000-0000000000d3';
const CHEESE = '0190b000-0000-7000-8000-0000000000a1';

const logged: string[] = [];
const newToken = (): string => randomBytes(32).toString('base64url');

async function createApp(db: object): Promise<INestApplication<App>> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(db)
    .compile();
  const app = moduleRef.createNestApplication<INestApplication<App>>({ logger: false });
  configureApp(app);
  await app.init();
  return app;
}

beforeEach(() => {
  const capture = (m: unknown) => {
    logged.push(String(m));
  };
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'error').mockImplementation(capture);
});

describe('F11 guest ordering (e2e)', () => {
  let app: INestApplication<App>;
  let db: FakeOrderDb;
  let tableToken: string;
  const http = () => request(app.getHttpServer());
  const place = (body: object) => http().post('/api/v1/orders').set('Origin', ORIGIN).send(body);
  const verify = (body: object) => http().post('/api/v1/orders/verify-table').set('Origin', ORIGIN).send(body);
  const body = (extra: object = {}) => ({
    tableToken,
    trackingToken: newToken(),
    items: [{ menuItemId: PIZZA, quantity: 2, instructions: 'less spicy' }],
    ...extra,
  });

  beforeEach(async () => {
    logged.length = 0;
    const { table, token } = fakeOrderTable({ number: 4, label: 'Patio' });
    tableToken = token;
    db = createFakeOrderDb({
      tables: [table],
      categories: [{ id: CAT, isActive: true }],
      dishes: [
        { id: PIZZA, categoryId: CAT, name: 'Chicken Pizza', price: '1200.50', isAvailable: true, isArchived: false },
        { id: KARAHI, categoryId: CAT, name: 'Karahi', price: '1800.00', isAvailable: true, isArchived: false },
        { id: DRAFT, categoryId: CAT, name: 'Draft', price: '5.00', isAvailable: false, isArchived: false },
      ],
      ingredients: [{ id: CHEESE, stock: '1000.000' }],
      recipes: [
        { menuItemId: PIZZA, ingredientId: CHEESE, quantityPerDish: '150.000' },
        { menuItemId: KARAHI, ingredientId: CHEESE, quantityPerDish: '20.000' },
        { menuItemId: DRAFT, ingredientId: CHEESE, quantityPerDish: '1.000' },
      ],
    });
    app = await createApp(db);
  });

  afterEach(async () => {
    await app.close();
  });

  describe('POST /api/v1/orders', () => {
    it('places an order without a session: 201, customer-safe allowlisted body, no-store', async () => {
      const res = await place(body());
      expect(res.status).toBe(201);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({
        order: {
          orderNumber: 101,
          status: 'PENDING',
          table: { number: 4, label: 'Patio' },
          items: [
            {
              name: 'Chicken Pizza',
              unitPrice: '1200.50',
              quantity: 2,
              instructions: 'less spicy',
              lineTotal: '2401.00',
            },
          ],
          subtotal: '2401.00',
          createdAt: '2026-12-21T12:00:00.000Z',
        },
        replayed: false,
      });
      const text = JSON.stringify(res.body);
      const [stored] = db.state.orders;
      if (stored === undefined) throw new Error('order not stored');
      for (const leak of [tableToken, stored.id, stored.trackingTokenHash, CHEESE, PIZZA, '150', 'stock']) {
        expect(text).not.toContain(leak);
      }
      expect(db.state.ingredients[0]?.stock).toBe('1000.000');
      expect(db.state.requirements).toEqual([
        expect.objectContaining({ ingredientId: CHEESE, requiredQuantity: '300.000' }),
      ]);
    });

    it('D5: an identical retry returns 200 with the same order and replayed=true', async () => {
      const payload = body();
      const first = await place(payload);
      const second = await place(payload);
      expect(second.status).toBe(200);
      expect(second.body).toEqual({ ...first.body, replayed: true });
      expect(db.state.orders).toHaveLength(1);
    });

    it.each([
      ['price', { items: [{ menuItemId: PIZZA, quantity: 1, price: '0.01' }] }],
      ['unitPrice', { items: [{ menuItemId: PIZZA, quantity: 1, unitPrice: '1.00' }] }],
      ['subtotal', { subtotal: '0.01' }],
      ['total', { total: '1.00' }],
      ['status', { status: 'SERVED' }],
      ['paymentStatus', { paymentStatus: 'PAID' }],
      ['tableId', { tableId: '0190b000-0000-7000-8000-000000000099' }],
      ['orderNumber', { orderNumber: 1 }],
      ['discount', { discount: '100' }],
    ])('rejects a tampered %s field with 400 and creates nothing', async (_field, extra) => {
      const res = await place(body(extra));
      expect(res.status).toBe(400);
      expect(db.state.orders).toHaveLength(0);
    });

    it.each([
      ['no items', { items: [] }],
      [
        '21 dishes',
        {
          items: Array.from({ length: 21 }, (_, i) => ({
            menuItemId: `0190b000-0000-7000-8000-${String(i).padStart(12, '0')}`,
            quantity: 1,
          })),
        },
      ],
      ['quantity 0', { items: [{ menuItemId: PIZZA, quantity: 0 }] }],
      ['quantity 21', { items: [{ menuItemId: PIZZA, quantity: 21 }] }],
      ['fractional quantity', { items: [{ menuItemId: PIZZA, quantity: 1.5 }] }],
      ['string quantity', { items: [{ menuItemId: PIZZA, quantity: '2' }] }],
      ['bad dish id', { items: [{ menuItemId: "1' OR '1'='1", quantity: 1 }] }],
      ['301-char instructions', { items: [{ menuItemId: PIZZA, quantity: 1, instructions: 'x'.repeat(301) }] }],
      ['items not an array', { items: { menuItemId: PIZZA, quantity: 1 } }],
    ])('rejects %s with 400', async (_name, extra) => {
      const res = await place(body(extra));
      expect(res.status).toBe(400);
      expect(db.state.orders).toHaveLength(0);
    });

    it('rejects missing or malformed tokens with 400 and an invalid table with 404', async () => {
      expect((await place(body({ tableToken: undefined }))).status).toBe(400);
      expect((await place(body({ trackingToken: 'short' }))).status).toBe(400);
      expect((await place(body({ tableToken: 'x'.repeat(65) }))).status).toBe(400);
      const res = await place(body({ tableToken: newToken() }));
      expect(res.status).toBe(404);
      expect(res.body.message).toBe(
        'This table link is not valid any more. Please scan the QR code on your table again.',
      );
      expect(db.state.orders).toHaveLength(0);
    });

    it('rejects an unavailable dish with 409 without naming it', async () => {
      const res = await place(
        body({
          items: [
            { menuItemId: PIZZA, quantity: 1 },
            { menuItemId: DRAFT, quantity: 1 },
          ],
        }),
      );
      expect(res.status).toBe(409);
      expect(res.body.message).toBe('One or more dishes are no longer available. Please review your cart.');
      expect(JSON.stringify(res.body)).not.toContain('Draft');
      expect(db.state.orders).toHaveLength(0);
    });

    it('treats instructions as plain text (no HTML processing) and never logs them or the tokens', async () => {
      const payload = body({
        items: [{ menuItemId: PIZZA, quantity: 1, instructions: '<img src=x onerror=alert(1)>' }],
      });
      const res = await place(payload);
      expect(res.status).toBe(201);
      expect(res.body.order.items[0].instructions).toBe('<img src=x onerror=alert(1)>');
      const logs = logged.join('\n');
      for (const secret of [payload.tableToken, payload.trackingToken, 'onerror']) expect(logs).not.toContain(secret);
    });

    it('requires an allowed Origin (CSRF guard) even though the route is public', async () => {
      const noOrigin = await http().post('/api/v1/orders').send(body());
      const evil = await http().post('/api/v1/orders').set('Origin', 'https://evil.example').send(body());
      expect([noOrigin.status, evil.status]).toEqual([403, 403]);
      expect(db.state.orders).toHaveLength(0);
    });

    it('does not expose order reads to guests (F15: 401) or other methods (no such routes: 404)', async () => {
      expect((await http().get('/api/v1/orders')).status).toBe(401);
      expect((await http().get(`/api/v1/orders/${PIZZA}`)).status).toBe(401);
      expect((await http().patch('/api/v1/orders').set('Origin', ORIGIN).send({})).status).toBe(404);
      expect((await http().delete('/api/v1/orders').set('Origin', ORIGIN)).status).toBe(404);
    });

    it(`is throttled at ${String(PLACE_ORDER_THROTTLE.limit)} requests per minute (D6)`, async () => {
      const payload = body();
      for (let i = 0; i < PLACE_ORDER_THROTTLE.limit; i += 1) expect((await place(payload)).status).toBeLessThan(300);
      expect((await place(payload)).status).toBe(429);
      expect(db.state.orders).toHaveLength(1);
    });
  });

  describe('POST /api/v1/orders/verify-table', () => {
    it('returns only the table number and label (200, no-store)', async () => {
      const res = await verify({ tableToken });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({ table: { number: 4, label: 'Patio' } });
    });

    it('rejects unknown/malformed tokens with 404 and unexpected fields with 400', async () => {
      expect((await verify({ tableToken: newToken() })).status).toBe(404);
      expect((await verify({ tableToken: 'abc' })).status).toBe(404);
      expect((await verify({ tableToken, tableId: 'x' })).status).toBe(400);
      expect((await verify({})).status).toBe(400);
      expect(logged.filter((l) => l.startsWith('order_table_rejected'))).toHaveLength(2);
    });

    it(`is throttled at ${String(VERIFY_TABLE_THROTTLE.limit)} requests per minute`, async () => {
      for (let i = 0; i < VERIFY_TABLE_THROTTLE.limit; i += 1) expect((await verify({ tableToken })).status).toBe(200);
      expect((await verify({ tableToken })).status).toBe(429);
    });
  });
});
