import { BadRequestException, ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { createFakeOrderViewsDb, type FakeOrderViewsDb } from '../../test/support/fake-order-views-db.js';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { ListOrdersQuery } from './dto/order-views.dto.js';
import { OrderViewsService } from './order-views.service.js';

type Role = AuthenticatedStaff['role'];
const actor = (role: Role): AuthenticatedStaff => ({
  id: `${role}-id`,
  fullName: 'Someone',
  email: 'someone@example.test',
  role,
  sessionId: 's',
});

let db: FakeOrderViewsDb;
let service: OrderViewsService;
let logs: string[];
const list = (role: Role, query: ListOrdersQuery = {}) => service.list(query, actor(role), 'req-1');
const numbers = async (role: Role, query: ListOrdersQuery = {}) =>
  (await list(role, query)).orders.map((o) => o.orderNumber);

beforeEach(() => {
  db = createFakeOrderViewsDb();
  service = new OrderViewsService(db as unknown as PrismaService);
  logs = [];
  vi.spyOn(Logger.prototype, 'warn').mockImplementation((m: unknown) => {
    logs.push(String(m));
  });
});

describe('OrderViewsService (F15)', () => {
  const seedAll = () => {
    db.add('PENDING'); // 101
    db.add('PREPARING'); // 102
    db.add('READY'); // 103
    db.add('SERVED'); // 104
    db.add('CANCELLED'); // 105
  };

  it('each role gets its own statuses from the same records', async () => {
    seedAll();
    expect(await numbers('OWNER')).toEqual([105, 104, 103, 102, 101]);
    expect(await numbers('KITCHEN_STAFF')).toEqual([105, 104]);
    expect(await numbers('WAITER')).toEqual([101, 102, 103]);
    expect(await numbers('WAITER', { view: 'history' })).toEqual([104]);
    const all = [...(await list('OWNER')).orders, ...(await list('WAITER')).orders];
    for (const o of all) expect(o.status).toBe(db.orders.find((row) => row.id === o.id)?.status);
  });

  it.each<[Role, ListOrdersQuery]>([
    ['KITCHEN_STAFF', { view: 'all' }],
    ['KITCHEN_STAFF', { view: 'active' }],
    ['KITCHEN_STAFF', { status: 'PENDING' }],
    ['KITCHEN_STAFF', { orderNumber: '101' }],
    ['WAITER', { view: 'all' }],
    ['WAITER', { view: 'history', status: 'CANCELLED' }],
    ['WAITER', { status: 'SERVED' }],
    ['WAITER', { orderNumber: '101' }],
  ])('%s may not ask for %j: 403 before any query', async (role, query) => {
    seedAll();
    await expect(list(role, query)).rejects.toBeInstanceOf(ForbiddenException);
    expect(db.queries).toHaveLength(0);
    expect(logs.join()).toContain(`order_view_refused role=${role} actor=${role}-id`);
  });

  it('staff queries never read prices, payment, names or tokens; the view is an exact allowlist', async () => {
    db.add('SERVED', { servedById: 'WAITER-id', note: '<b>x</b>' });
    db.add('SERVED');
    const waiter = await list('WAITER', { view: 'history' });
    expect(waiter.orders.map((o) => ('servedByMe' in o ? o.servedByMe : null))).toEqual([false, true]);
    const kitchen = await list('KITCHEN_STAFF');
    const common = ['id', 'orderNumber', 'status', 'table', 'items', 'createdAt', 'acceptedAt', 'readyAt'];
    const keys = [...common, 'servedAt', 'cancelledAt'];
    expect(Object.keys(kitchen.orders[0] ?? {})).toEqual(keys);
    expect(Object.keys(waiter.orders[0] ?? {})).toEqual([...keys, 'servedByMe']);
    for (const q of db.queries) {
      expect(JSON.stringify(q.select)).not.toMatch(/price|subtotal|payment|token|fullName|cancelReason/i);
    }
    expect(JSON.stringify([waiter, kitchen])).not.toMatch(/secret|1200|2401|Name"/);
  });

  it('owner list and detail: exact money, payment state and who did each step, without secrets', async () => {
    const row = db.add('SERVED', { note: 'less spicy' });
    expect((await list('OWNER')).orders[0]).toEqual({
      id: row.id,
      orderNumber: 101,
      status: 'SERVED',
      paymentStatus: 'UNPAID',
      table: { number: 4, label: 'Patio' },
      itemCount: 2,
      subtotal: '2401.00',
      createdAt: row.createdAt.toISOString(),
    });
    const detail = await service.detail(row.id);
    expect(detail.items).toEqual([
      { name: 'Pizza', quantity: 2, unitPrice: '1200.50', lineTotal: '2401.00', instructions: 'less spicy' },
    ]);
    expect(detail.timeline.map((t) => [t.status, t.by])).toEqual([
      ['PENDING', null],
      ['PREPARING', 'Cook Name'],
      ['READY', 'Cook Name'],
      ['SERVED', 'Waiter Name'],
    ]);
    expect(JSON.stringify(detail)).not.toMatch(/secret|cook-id|waiter-id/);
    const cancelled = await service.detail(db.add('CANCELLED').id);
    expect(cancelled.timeline.map((t) => t.status)).toEqual(['PENDING', 'CANCELLED']);
    expect(cancelled.cancelReason).toBe('Guest left');
    await expect(service.detail('missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('staff history stops after 7 days; the owner still sees everything', async () => {
    db.add('SERVED', { hoursAgo: 7 * 24 + 1 });
    db.add('SERVED', { hoursAgo: 7 * 24 - 1 });
    db.add('CANCELLED', { hoursAgo: 8 * 24 });
    expect(await numbers('KITCHEN_STAFF')).toEqual([102]);
    expect(await numbers('WAITER', { view: 'history' })).toEqual([102]);
    expect(await numbers('OWNER')).toEqual([103, 102, 101]);
  });

  it('pages of 25 without duplicates or gaps, even when a new order arrives in between', async () => {
    for (let i = 0; i < 60; i += 1) db.add('PENDING');
    const first = await list('OWNER');
    expect(first.orders).toHaveLength(25);
    db.add('PENDING');
    const second = await list('OWNER', { cursor: first.nextCursor ?? '' });
    const third = await list('OWNER', { cursor: second.nextCursor ?? '' });
    expect(third.nextCursor).toBeNull();
    const seen = [...first.orders, ...second.orders, ...third.orders].map((o) => o.orderNumber);
    expect(seen).toEqual(Array.from({ length: 60 }, (_, i) => 160 - i));

    const active = await list('WAITER', { limit: '2' });
    expect(active.orders.map((o) => o.orderNumber)).toEqual([101, 102]);
    expect(await numbers('WAITER', { limit: '2', cursor: active.nextCursor ?? '' })).toEqual([103, 104]);
  });

  it('owner filters by status and exact order number; limit is bounded', async () => {
    seedAll();
    expect(await numbers('OWNER', { status: 'READY' })).toEqual([103]);
    expect(await numbers('OWNER', { orderNumber: '104' })).toEqual([104]);
    expect(await numbers('OWNER', { orderNumber: '104', status: 'READY' })).toEqual([]);
    for (const limit of ['0', '101']) {
      await expect(list('OWNER', { limit })).rejects.toBeInstanceOf(BadRequestException);
    }
  });
});
