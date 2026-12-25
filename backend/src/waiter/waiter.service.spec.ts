import { ConflictException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import {
  createFakeKitchenDb,
  type FakeKitchenDb,
  type FakeKitchenOrder,
  kitchenIngredient,
} from '../../test/support/fake-kitchen-db.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { BUSY_MESSAGE, WaiterService } from './waiter.service.js';
import { WAITER_READY_LIMIT } from './waiter.types.js';

const TABLE = { id: '0190a000-0000-7000-8000-0000000000a1', number: 7, label: 'Window' };
const COOK = '0190a000-0000-7000-8000-000000000002';
const WAITER = '0190a000-0000-7000-8000-000000000003';
const WAITER_2 = '0190a000-0000-7000-8000-000000000005';
const FLOUR = '0190a000-0000-7000-8000-0000000000c1';

let db: FakeKitchenDb;
let service: WaiterService;
const logged: string[] = [];

function readyOrder(readyAt = new Date('2026-12-22T12:10:00Z')): FakeKitchenOrder {
  const order = db.addOrder({
    tableId: TABLE.id,
    items: [
      { name: 'Pizza', quantity: 2, instructions: 'less <b>spicy</b>' },
      { name: 'Garlic bread', quantity: 1 },
    ],
    requirements: [{ ingredientId: FLOUR, quantity: '200.000' }],
  });
  const acceptedAt = new Date('2026-12-22T12:00:00Z');
  Object.assign(order, {
    status: 'READY',
    acceptedById: COOK,
    acceptedAt,
    inventoryDeductedAt: acceptedAt,
    readyById: COOK,
    readyAt,
    version: 2,
  });
  return order;
}
const row = (id: string) => db.state.orders.find((o) => o.id === id);
/** Everything F14 must never change: stock, versions, movements, requirements, items and payment state. */
const protectedState = () =>
  JSON.stringify(
    [
      db.state.ingredients,
      db.state.movements,
      db.state.requirements,
      db.state.items,
      db.state.orders.map((o) => [o.id, o.paymentStatus, o.acceptedById, o.acceptedAt, o.readyById, o.readyAt]),
    ],
    (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
  );

beforeEach(() => {
  logged.length = 0;
  const capture = (m: unknown) => {
    logged.push(String(m));
  };
  vi.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  db = createFakeKitchenDb({
    tables: [TABLE],
    users: [COOK, WAITER, WAITER_2],
    ingredients: [kitchenIngredient({ id: FLOUR, stock: '1000.000', stockVersion: 4n })],
  });
  service = new WaiterService(db as unknown as PrismaService);
});

describe('WaiterService.readyOrders', () => {
  it('returns only READY orders, longest waiting first, with a deterministic tie-break and minimal fields', async () => {
    const same = new Date('2026-12-22T12:05:00Z');
    const late = readyOrder(new Date('2026-12-22T12:20:00Z'));
    const tieA = readyOrder(same);
    const tieB = readyOrder(same);
    for (const status of ['PENDING', 'PREPARING', 'SERVED', 'CANCELLED'] as const) readyOrder().status = status;

    const result = await service.readyOrders();
    expect(result.hasMore).toBe(false);
    expect(result.orders.map((o) => o.orderNumber)).toEqual([tieA.orderNumber, tieB.orderNumber, late.orderNumber]);
    expect(result.orders[0]).toEqual({
      id: tieA.id,
      orderNumber: tieA.orderNumber,
      status: 'READY',
      table: { number: 7, label: 'Window' },
      items: [
        { name: 'Garlic bread', quantity: 1, instructions: null, imageUrl: null },
        { name: 'Pizza', quantity: 2, instructions: 'less <b>spicy</b>', imageUrl: null },
      ],
      readyAt: same.toISOString(),
    });
  });

  it('caps the list at 100 and reports that more exist', async () => {
    for (let i = 0; i < WAITER_READY_LIMIT; i += 1) readyOrder();
    expect(await service.readyOrders()).toMatchObject({ hasMore: false });
    readyOrder();
    const result = await service.readyOrders();
    expect(result.orders).toHaveLength(WAITER_READY_LIMIT);
    expect(result.hasMore).toBe(true);
  });
});

describe('WaiterService.markServed', () => {
  it('READY -> SERVED with servedBy/servedAt, version + 1, one audit event and nothing else changed', async () => {
    const order = readyOrder();
    const before = protectedState();
    const result = await service.markServed(order.id.toUpperCase(), WAITER, 'req-1');

    expect(result).toMatchObject({ replayed: false, order: { id: order.id, status: 'SERVED' } });
    expect(row(order.id)).toMatchObject({ status: 'SERVED', servedById: WAITER, version: 3, paymentStatus: 'UNPAID' });
    expect(row(order.id)?.servedAt).toBeInstanceOf(Date);
    expect(protectedState()).toBe(before);
    expect(db.sql).toHaveLength(2);
    expect(db.sql[0]).toContain('lock_timeout');
    expect(db.sql[1]).toMatch(/FROM orders WHERE id = .* FOR UPDATE/);
    expect(logged).toEqual([`waiter_order_served order=${order.id} actor=${WAITER} [req-1]`]);
    expect((await service.readyOrders()).orders).toEqual([]);
  });

  it('same-waiter retry replays without touching version, servedAt, servedBy or the audit log', async () => {
    const order = readyOrder();
    const first = await service.markServed(order.id, WAITER);
    const before = { ...row(order.id) };
    const state = protectedState();
    logged.length = 0;
    expect(await service.markServed(order.id, WAITER)).toEqual({ order: first.order, replayed: true });
    expect(row(order.id)).toEqual(before);
    expect(protectedState()).toBe(state);
    expect(logged).toEqual([]);
  });

  it('a different waiter gets 409 and the original attribution stays', async () => {
    const order = readyOrder();
    await service.markServed(order.id, WAITER);
    const before = { ...row(order.id) };
    await expect(service.markServed(order.id, WAITER_2)).rejects.toThrow(
      `Order #${String(order.orderNumber)} was already served by another waiter.`,
    );
    expect(row(order.id)).toEqual(before);
    expect(logged.at(-1)).toContain('waiter_serve_rejected reason=already_served');
  });

  it.each([
    ['PENDING', /not ready to serve yet/, 'not_ready'],
    ['PREPARING', /not ready to serve yet/, 'not_ready'],
    ['CANCELLED', /was cancelled/, 'cancelled'],
  ] as const)('invalid transition from %s: 409 and unchanged', async (status, message, reason) => {
    const order = readyOrder();
    order.status = status;
    const before = { ...order };
    const error = await service.markServed(order.id, WAITER).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as Error).message).toMatch(message);
    expect(row(order.id)).toEqual(before);
    expect(logged.join('\n')).toContain(`reason=${reason}`);
  });

  it('a later status never replays, even for the serving waiter (the guarantee covers SERVED only)', async () => {
    const order = readyOrder();
    Object.assign(order, { status: 'CANCELLED', servedById: WAITER, servedAt: new Date() });
    await expect(service.markServed(order.id, WAITER)).rejects.toBeInstanceOf(ConflictException);
  });

  it.each([
    ['same waiter', [WAITER, WAITER, WAITER, WAITER], 3, 0],
    ['different waiters', [WAITER, WAITER_2, WAITER_2, WAITER_2], 0, 3],
  ] as const)('concurrent requests by %s: one transition', async (_, actors, replays, conflicts) => {
    const order = readyOrder();
    const results = await Promise.allSettled(actors.map((a) => service.markServed(order.id, a)));
    expect(results.filter((r) => r.status === 'fulfilled' && !r.value.replayed)).toHaveLength(1);
    expect(results.filter((r) => r.status === 'fulfilled' && r.value.replayed)).toHaveLength(replays);
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictException)).toHaveLength(
      conflicts,
    );
    expect(row(order.id)?.version).toBe(3);
    expect(logged.filter((l) => l.startsWith('waiter_order_served'))).toHaveLength(1);
  });

  it('rolls the whole change back when a step after the update fails; no audit event', async () => {
    const order = readyOrder();
    const before = { ...order };
    db.hooks.afterOrderUpdate = () => {
      throw new Error('boom');
    };
    await expect(service.markServed(order.id, WAITER)).rejects.toThrow('boom');
    expect(row(order.id)).toEqual(before);
    expect(logged).toEqual([]);
  });

  it('unknown order: 404; lock timeout and deadlock: 503 with a safe message', async () => {
    await expect(service.markServed('0190a000-0000-7000-8000-0000000000ff', WAITER)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    const order = readyOrder();
    for (const code of ['P2028', 'P2034']) {
      db.hooks.failNextTransaction = Object.assign(new Error('internal detail'), { code });
      const error = await service.markServed(order.id, WAITER).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect((error as Error).message).toBe(BUSY_MESSAGE);
    }
    expect(row(order.id)?.status).toBe('READY');
  });

  it('never logs instructions', async () => {
    await service.markServed(readyOrder().id, WAITER);
    expect(logged.join('\n')).not.toMatch(/spicy|Pizza|Window/);
  });
});
