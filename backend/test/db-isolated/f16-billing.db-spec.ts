/**
 * F16 payments against real PostgreSQL. SEPARATE APPROVAL REQUIRED (Gate 2).
 *
 * Runs as restaurant_app @ restaurant_test only (connectIsolated refuses anything else), on the shared fixture table
 * 8999 / fixture dish. PERMANENT DATA: payments cannot be deleted by restaurant_app, so each run leaves exactly two
 * SERVED + PAID orders with their payments. afterAll deletes strictly the other orders this run created. No existing
 * row, stock, movement or permission is touched.
 */
import { randomBytes } from 'node:crypto';
import { ConflictException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { BillingService } from '../../src/billing/billing.service.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { cancelRetainedPendingOrders, connectIsolated } from './isolated-db.ts';

const RUN = `zz-f16-${randomBytes(4).toString('hex')}`;
const FIXTURE = 'zz-f12-fixture';
const FIXTURE_TABLE_NUMBER = 8999;
const NO_ROW = '00000000-0000-7000-8000-000000000000';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('F16 billing (restaurant_app @ restaurant_test)', () => {
  let prisma: PrismaClient;
  let service: BillingService;
  let owner = '';
  let other = '';
  let tableId = '';
  let dishId = '';
  const runOrders: string[] = [];

  async function addOrder(status: 'READY' | 'SERVED' = 'SERVED') {
    const at = new Date();
    const order = await prisma.order.create({
      data: {
        tableId,
        trackingTokenHash: randomBytes(32).toString('hex'),
        subtotal: '2401.30',
        status,
        acceptedById: owner,
        acceptedAt: at,
        inventoryDeductedAt: at,
        readyById: owner,
        readyAt: at,
        ...(status === 'SERVED' ? { servedById: owner, servedAt: at } : {}),
        items: {
          create: [
            { menuItemId: dishId, nameSnapshot: `${RUN} Pizza`, unitPriceSnapshot: '1200.50', quantity: 2 },
            { menuItemId: dishId, nameSnapshot: `${RUN} Tea`, unitPriceSnapshot: '0.10', quantity: 3 },
          ],
        },
      },
      select: { id: true, orderNumber: true },
    });
    runOrders.push(order.id);
    return order;
  }
  const state = (id: string) =>
    prisma.order.findUniqueOrThrow({
      where: { id },
      select: { status: true, paymentStatus: true, version: true, subtotal: true, payment: true },
    });
  /** Values a payment must never change. */
  const stockState = async () =>
    JSON.stringify([
      await prisma.inventoryMovement.count(),
      (await prisma.ingredient.aggregate({ _sum: { stockQuantity: true } }))._sum.stockQuantity?.toFixed(3),
    ]);

  beforeAll(async () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    prisma = await connectIsolated();
    service = new BillingService(prisma as unknown as PrismaService);
    const [first, second] = await prisma.user.findMany({
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: 2,
    });
    const table = await prisma.restaurantTable.findFirst({
      where: { number: FIXTURE_TABLE_NUMBER, label: FIXTURE },
      select: { id: true },
    });
    const dish = await prisma.menuItem.findFirst({ where: { name: `${FIXTURE} dish` }, select: { id: true } });
    if (!first || !second || !table || !dish) throw new Error('Refusing to run: the shared F12 fixture is missing.');
    owner = first.id;
    other = second.id;
    tableId = table.id;
    dishId = dish.id;
  }, 60_000);

  afterAll(async () => {
    // Maintenance Phase 5 (D5): DELETE is revoked for the runtime role; run rows are retained and retired instead.
    if (owner !== '') await cancelRetainedPendingOrders(prisma, runOrders, owner);
    await prisma.$disconnect();
  }, 60_000);

  it('concurrent payments record exactly one; retries and lists are right; nothing else changes', async () => {
    const order = await addOrder();
    const stock = await stockState();
    expect(await state(order.id)).toMatchObject({ status: 'SERVED', paymentStatus: 'UNPAID', payment: null });
    const results = await Promise.allSettled(
      [owner, other, owner, other, owner, other].map((actor) => service.recordPayment(order.id, {}, actor)),
    );
    const fresh = results.filter((r) => r.status === 'fulfilled' && !r.value.replayed);
    expect(fresh).toHaveLength(1);
    expect(results.every((r) => r.status === 'fulfilled' || r.reason instanceof ConflictException)).toBe(true);
    const paid = await state(order.id);
    expect(paid).toMatchObject({ status: 'SERVED', paymentStatus: 'PAID', version: 1 });
    expect(paid.payment?.totalAmount.toFixed(2)).toBe('2401.30');
    const loser = paid.payment?.recordedById === owner ? other : owner;
    await expect(service.recordPayment(order.id, {}, loser)).rejects.toThrow('already paid');
    expect(await prisma.payment.count({ where: { orderId: order.id } })).toBe(1);

    const cursor = String(order.orderNumber - 1);
    const unpaidList = await service.list({ payment: 'UNPAID', cursor, limit: '100' });
    expect(unpaidList.orders.map((o) => o.id)).not.toContain(order.id);
    const paidList = await service.list({ payment: 'PAID', limit: '100' });
    expect(paidList.orders.find((o) => o.id === order.id)?.payment?.total).toBe('2401.30');
    expect(await stockState()).toBe(stock);
  });

  it('stores an exact discount; the database refuses a second payment and any payment deletion', async () => {
    const order = await addOrder();
    const { bill } = await service.recordPayment(
      order.id,
      { discount: '100.05', discountReason: `${RUN} test` },
      owner,
    );
    expect(bill.payment).toMatchObject({ discount: '100.05', total: '2301.25', discountReason: `${RUN} test` });
    const second = prisma.payment.create({
      data: { orderId: order.id, subtotal: '1.00', totalAmount: '1.00', recordedById: owner },
    });
    await expect(second).rejects.toMatchObject({ code: 'P2002' });
    // The privilege is checked before any row is looked up, so an id that matches nothing is enough.
    await expect(prisma.$executeRaw`DELETE FROM payments WHERE id = ${NO_ROW}::uuid`).rejects.toThrow(/42501|denied/);
  });

  it('a wrong total violates the CHECK constraint and the whole transaction rolls back', async () => {
    const order = await addOrder();
    const attempt = prisma.$transaction(async (tx) => {
      await tx.order.update({ where: { id: order.id }, data: { paymentStatus: 'PAID' } });
      await tx.payment.create({
        data: { orderId: order.id, subtotal: '2401.30', totalAmount: '1.00', recordedById: owner },
      });
    });
    await expect(attempt).rejects.toThrow(/payments_total_consistent_chk/);
    expect(await state(order.id)).toMatchObject({ paymentStatus: 'UNPAID', payment: null });
  });

  it('READY orders are refused; a locked order gives a safe 503 and stays UNPAID', async () => {
    const ready = await addOrder('READY');
    await expect(service.recordPayment(ready.id, {}, owner)).rejects.toThrow('not been served');
    const order = await addOrder();
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id}::uuid FOR UPDATE`;
        await released;
      },
      { timeout: 15_000 },
    );
    await sleep(200);
    try {
      await expect(service.recordPayment(order.id, {}, owner)).rejects.toThrow(ServiceUnavailableException);
    } finally {
      release();
      await holder;
    }
    expect(await state(order.id)).toMatchObject({ paymentStatus: 'UNPAID', version: 0, payment: null });
  }, 30_000);
});
