/**
 * F17 alerts and outbox against real PostgreSQL. SEPARATE APPROVAL REQUIRED (Gate 3).
 *
 * Runs as restaurant_app @ restaurant_test only (connectIsolated refuses anything else), after the F17 migration and
 * the REVOKE DELETE hardening. No AWS call: the publisher is a stub, and the owner lookup of the relay is replaced by a
 * fixed example address, because restaurant_test may hold any number of owners.
 * PERMANENT DATA: each run leaves its own throw-away ingredients (archived at the end) with their movements, alerts and
 * events, because the runtime role cannot delete them. The reconciler test opens in-app alerts for ingredients of
 * earlier fixtures that are already low, and the relay test may finish pending events of earlier specs with the stub.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { AppConfig } from '../../src/config/env.validation.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { IngredientsService } from '../../src/ingredients/ingredients.service.js';
import { InventoryService } from '../../src/inventory/inventory.service.js';
import { LEASE_MS, OutboxRelayService } from '../../src/notifications/outbox-relay.service.js';
import type { SqsPublisher } from '../../src/notifications/sqs-publisher.js';
import type { StockEmailMessage } from '../../src/notifications/stock-email-message.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { StockAlertReconciler } from '../../src/stock-alerts/stock-alert-reconciler.js';
import { StockAlertsService } from '../../src/stock-alerts/stock-alerts.service.js';
import { connectIsolated } from './isolated-db.ts';

const RUN = `zz-f17-${randomBytes(4).toString('hex')}`;
const NO_ROW = '00000000-0000-7000-8000-000000000000';
const config = {
  get: (key: string) => (key === 'STOCK_EMAIL_ENABLED' ? true : 'test'),
} as unknown as ConfigService<AppConfig, true>;

describe('F17 stock alerts (restaurant_app @ restaurant_test)', () => {
  let prisma: PrismaClient;
  let ingredients: IngredientsService;
  let inventory: InventoryService;
  let actor: AuthenticatedStaff;
  const created: string[] = [];

  async function ingredient(stock: string): Promise<string> {
    const made = await ingredients.create(
      { name: `${RUN} ${String(created.length)}`, unit: 'G', initialStock: stock, minimumStock: '100' },
      actor,
    );
    created.push(made.id);
    return made.id;
  }
  async function change(id: string, type: 'WASTE' | 'STOCK_IN' | 'ADJUSTMENT', value: string) {
    const row = await prisma.ingredient.findUniqueOrThrow({ where: { id } });
    return inventory.adjust(
      {
        ingredientId: id,
        type,
        ...(type === 'ADJUSTMENT' ? { countedStock: value } : { quantity: value }),
        reason: RUN,
        expectedStock: row.stockQuantity.toFixed(3),
        expectedStockVersion: row.stockVersion.toString(),
      },
      randomUUID(),
      actor,
    );
  }
  const alertsOf = (id: string) =>
    prisma.stockAlert.findMany({
      where: { ingredientId: id },
      include: { events: true },
      orderBy: { openedAt: 'asc' },
    });
  /** Makes this ingredient's pending events due now, before any other event. */
  const makeDue = (id: string) =>
    prisma.notificationOutbox.updateMany({
      where: { alert: { ingredientId: id }, status: 'PENDING' },
      data: { availableAt: new Date(0) },
    });
  function relay(publish: (message: StockEmailMessage) => Promise<void>) {
    const oneOwner = prisma.$extends({
      query: { user: { findMany: () => Promise.resolve([{ email: 'owner@example.com' }]) } },
    });
    return new OutboxRelayService(oneOwner as unknown as PrismaService, { publish } as unknown as SqsPublisher, config);
  }

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    prisma = await connectIsolated();
    ingredients = new IngredientsService(prisma as unknown as PrismaService);
    inventory = new InventoryService(prisma as unknown as PrismaService);
    const user = await prisma.user.findFirstOrThrow({ select: { id: true }, orderBy: { createdAt: 'asc' } });
    actor = { id: user.id, fullName: 'Test', email: 'owner@example.com', role: 'OWNER', sessionId: 'x' };
  }, 60_000);

  afterAll(async () => {
    for (const id of created) await ingredients.update(id, { isArchived: true }, actor);
    await prisma.$disconnect();
  }, 60_000);

  it('follows the whole lifecycle with one open episode at a time', async () => {
    const id = await ingredient('150');
    await change(id, 'WASTE', '100');
    await change(id, 'WASTE', '50');
    await change(id, 'STOCK_IN', '100');
    await change(id, 'WASTE', '1');
    const [first, second, ...rest] = await alertsOf(id);
    expect(rest).toHaveLength(0);
    expect(first).toMatchObject({ openKey: null, severity: 'OUT_OF_STOCK', version: 2, resolution: 'STOCK_RECOVERED' });
    expect(first?.events).toHaveLength(2);
    expect(second).toMatchObject({ openKey: id, severity: 'LOW_STOCK', version: 1 });
  });

  it('concurrent stock changes and reconcilers create one episode and one event', async () => {
    const id = await ingredient('150');
    const reconcile = () => new StockAlertReconciler(prisma as unknown as PrismaService, config).reconcile();
    const results = await Promise.allSettled([
      change(id, 'WASTE', '60'),
      change(id, 'WASTE', '60'),
      change(id, 'WASTE', '60'),
      reconcile(),
      reconcile(),
    ]);
    expect(results.slice(0, 3).filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const alerts = await alertsOf(id);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.events).toHaveLength(1);
  });

  it('marks only the seen version as read', async () => {
    const id = await ingredient('150');
    const service = new StockAlertsService(prisma as unknown as PrismaService);
    await change(id, 'WASTE', '100');
    const [alert] = await alertsOf(id);
    if (!alert) throw new Error('no alert');
    await change(id, 'WASTE', '50');
    expect((await service.markRead([{ id: alert.id, version: 1 }], actor.id)).marked).toBe(0);
    expect((await service.markRead([{ id: alert.id, version: 2 }], actor.id)).marked).toBe(1);
    const row = (await service.list()).alerts.find((a) => a.id === alert.id);
    expect(row).toMatchObject({ isRead: true, stockStatus: 'OUT_OF_STOCK', stockQuantity: '0.000' });
  });

  it('publishes once with two relays, and stock can change during the AWS call', async () => {
    const id = await ingredient('150');
    await change(id, 'WASTE', '100');
    await makeDue(id);
    const sent: string[] = [];
    const publish = async (message: StockEmailMessage) => {
      if (!message.ingredient.name.startsWith(RUN)) return;
      sent.push(message.eventId);
      await change(id, 'WASTE', '10'); // would hit the lock timeout if the relay still held a lock
    };
    await Promise.all([relay(publish).run(), relay(publish).run()]);
    const event = (await alertsOf(id))[0]?.events[0];
    expect(sent).toEqual([event?.id]);
    expect(event).toMatchObject({ status: 'PUBLISHED', attempts: 1, leaseToken: null });
  });

  it('supersedes an outdated event, and a stale worker cannot overwrite a newer lease', async () => {
    const id = await ingredient('150');
    await change(id, 'WASTE', '100');
    await change(id, 'WASTE', '50');
    await makeDue(id);
    let calls = 0;
    const publish = async (message: StockEmailMessage) => {
      if (!message.ingredient.name.startsWith(RUN)) return;
      calls += 1;
      expect(message.eventType).toBe('inventory.out_of_stock');
      // Another worker takes the lease while this one is still talking to AWS.
      await prisma.notificationOutbox.update({
        where: { id: message.eventId },
        data: { leaseToken: randomUUID(), leaseUntil: new Date(Date.now() + LEASE_MS) },
      });
    };
    await relay(publish).run();
    const events = (await alertsOf(id))[0]?.events ?? [];
    expect(calls).toBe(1);
    expect(events.find((e) => e.severity === 'LOW_STOCK')).toMatchObject({
      status: 'SUPERSEDED',
      lastOutcomeCode: 'SEVERITY_CHANGED',
    });
    expect(events.find((e) => e.severity === 'OUT_OF_STOCK')).toMatchObject({ status: 'PENDING' });
  });

  it('the database refuses deletes, a second open episode and inconsistent rows', async () => {
    const id = await ingredient('50');
    await expect(prisma.$executeRaw`DELETE FROM stock_alerts WHERE id = ${NO_ROW}::uuid`).rejects.toThrow(
      /42501|denied/,
    );
    await expect(prisma.$executeRaw`DELETE FROM notification_outbox WHERE id = ${NO_ROW}::uuid`).rejects.toThrow(
      /42501|denied/,
    );
    const second = prisma.stockAlert.create({ data: { ingredientId: id, openKey: id, severity: 'LOW_STOCK' } });
    await expect(second).rejects.toMatchObject({ code: 'P2002' });
    const [alert] = await alertsOf(id);
    if (!alert) throw new Error('no alert');
    await expect(
      prisma.stockAlert.update({ where: { id: alert.id }, data: { resolvedAt: new Date() } }),
    ).rejects.toThrow(/stock_alerts_/);
  });
});
