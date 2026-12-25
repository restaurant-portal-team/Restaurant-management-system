/**
 * F15 order views and guest tracking against real PostgreSQL. SEPARATE APPROVAL REQUIRED (Gate 2).
 *
 * Runs as restaurant_app @ restaurant_test only (connectIsolated refuses anything else). F15 itself only reads. The
 * fixtures are throw-away orders on the shared fixture table 8999 / fixture dish; afterAll deletes strictly the orders
 * and items whose ids this run created. No existing row, stock, movement or permission is touched.
 */
import { randomBytes } from 'node:crypto';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { OrderViewsService } from '../../src/orders/order-views.service.js';
import { OrdersService } from '../../src/orders/orders.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { hashOrderingToken } from '../../src/tables/ordering-token.js';
import { cancelRetainedPendingOrders, connectIsolated } from './isolated-db.ts';

const RUN = `zz-f15-${randomBytes(4).toString('hex')}`;
const FIXTURE = 'zz-f12-fixture';
const FIXTURE_TABLE_NUMBER = 8999;
const DAY = 86_400_000;
type Status = 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';

describe('F15 order views (restaurant_app @ restaurant_test, throw-away orders)', () => {
  let prisma: PrismaClient;
  let views: OrderViewsService;
  let orders: OrdersService;
  let userId = '';
  let tableId = '';
  let dishId = '';
  const runOrders: string[] = [];

  async function addOrder(status: Status, daysAgo = 0) {
    const at = new Date(Date.now() - daysAgo * DAY - 60_000);
    const token = randomBytes(32).toString('base64url');
    const accepted = status === 'PREPARING' || status === 'READY' || status === 'SERVED';
    const order = await prisma.order.create({
      data: {
        tableId,
        trackingTokenHash: hashOrderingToken(token),
        subtotal: '100.00',
        status,
        createdAt: at,
        ...(accepted ? { acceptedById: userId, acceptedAt: at, inventoryDeductedAt: at } : {}),
        ...(status === 'READY' || status === 'SERVED' ? { readyById: userId, readyAt: at } : {}),
        ...(status === 'SERVED' ? { servedById: userId, servedAt: at } : {}),
        ...(status === 'CANCELLED' ? { cancelledAt: at } : {}),
        items: {
          create: [{ menuItemId: dishId, nameSnapshot: `${RUN} Pizza`, unitPriceSnapshot: '50.00', quantity: 2 }],
        },
      },
      select: { id: true, orderNumber: true },
    });
    runOrders.push(order.id);
    return { ...order, token };
  }
  const actor = (role: AuthenticatedStaff['role']): AuthenticatedStaff => ({
    id: userId,
    fullName: 'n/a',
    email: 'f15@example.test',
    role,
    sessionId: 'n/a',
  });
  /** Order numbers of this run that a role sees, walking every page. */
  async function visible(role: AuthenticatedStaff['role'], view?: 'active' | 'history', limit = '100') {
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const page = await views.list({ limit, ...(view ? { view } : {}), ...(cursor ? { cursor } : {}) }, actor(role));
      seen.push(...page.orders.filter((o) => runOrders.includes(o.id)).map((o) => o.orderNumber));
      cursor = page.nextCursor;
    } while (cursor !== null);
    return seen;
  }

  beforeAll(async () => {
    prisma = await connectIsolated();
    views = new OrderViewsService(prisma as unknown as PrismaService);
    orders = new OrdersService(prisma as unknown as PrismaService);
    const user = await prisma.user.findFirst({ select: { id: true }, orderBy: { createdAt: 'asc' } });
    const table = await prisma.restaurantTable.findFirst({
      where: { number: FIXTURE_TABLE_NUMBER, label: FIXTURE },
      select: { id: true },
    });
    const dish = await prisma.menuItem.findFirst({ where: { name: `${FIXTURE} dish` }, select: { id: true } });
    if (!user || !table || !dish) throw new Error('Refusing to run: the shared F12 fixture is missing.');
    userId = user.id;
    tableId = table.id;
    dishId = dish.id;
  }, 60_000);

  afterAll(async () => {
    // Maintenance Phase 5 (D5): DELETE is revoked for the runtime role; run rows are retained and retired instead.
    if (userId !== '') await cancelRetainedPendingOrders(prisma, runOrders, userId);
    await prisma.$disconnect();
  }, 60_000);

  it('one record, role-specific views: statuses, order and the 7-day limit', async () => {
    const pending = await addOrder('PENDING');
    const preparing = await addOrder('PREPARING');
    const ready = await addOrder('READY');
    const served = await addOrder('SERVED');
    const cancelled = await addOrder('CANCELLED');
    const old = await addOrder('SERVED', 8);
    const n = (...list: { orderNumber: number }[]) => list.map((o) => o.orderNumber);
    expect(await visible('WAITER', 'active')).toEqual(n(pending, preparing, ready));
    expect(await visible('WAITER', 'history')).toEqual(n(served));
    expect(await visible('KITCHEN_STAFF')).toEqual(n(cancelled, served));
    expect(await visible('OWNER')).toEqual(n(old, cancelled, served, ready, preparing, pending));
    // Small pages return the same orders: no gaps or duplicates.
    expect(await visible('WAITER', 'active', '1')).toEqual(n(pending, preparing, ready));
  });

  it('a status change is visible to staff, owner and guest from the same row', async () => {
    const order = await addOrder('PENDING');
    const now = new Date();
    await prisma.order.update({
      where: { id: order.id },
      data: { status: 'PREPARING', acceptedById: userId, acceptedAt: now, inventoryDeductedAt: now },
    });
    const [guest] = await orders.trackOrders([order.token]);
    const detail = await views.detail(order.id);
    expect(guest).toMatchObject({ orderNumber: order.orderNumber, status: 'PREPARING', subtotal: '100.00' });
    expect(detail).toMatchObject({ status: 'PREPARING', itemCount: 2, subtotal: '100.00' });
    expect(detail.timeline.map((step) => step.status)).toEqual(['PENDING', 'PREPARING']);
    expect(detail.items[0]).toMatchObject({ unitPrice: '50.00', lineTotal: '100.00' });
  });

  it('tracking returns only the orders whose token is presented', async () => {
    const mine = await addOrder('READY');
    const theirs = await addOrder('READY');
    const found = await orders.trackOrders([
      mine.token,
      randomBytes(32).toString('base64url'),
      String(theirs.orderNumber),
    ]);
    expect(found.map((o) => o.orderNumber)).toEqual([mine.orderNumber]);
  });

  it('views never change an order, stock or movements', async () => {
    const order = await addOrder('SERVED');
    const snapshot = async () =>
      JSON.stringify([
        await prisma.order.findUniqueOrThrow({
          where: { id: order.id },
          select: { status: true, version: true, paymentStatus: true, updatedAt: true },
        }),
        await prisma.inventoryMovement.count(),
        (await prisma.ingredient.aggregate({ _sum: { stockQuantity: true } }))._sum.stockQuantity?.toFixed(3),
      ]);
    const before = await snapshot();
    for (const role of ['OWNER', 'KITCHEN_STAFF', 'WAITER'] as const) await views.list({}, actor(role));
    await views.detail(order.id);
    await orders.trackOrders([order.token]);
    expect(await snapshot()).toBe(before);
  });
});
