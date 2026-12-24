/**
 * F17 alerts and outbox against real PostgreSQL. SEPARATE APPROVAL REQUIRED (Gate 3).
 *
 * Runs as restaurant_app @ restaurant_test only (connectIsolated refuses anything else), after the F17 migration and
 * the REVOKE DELETE hardening. No AWS call: the publisher is a stub, and the owner lookup of the relay is replaced by a
 * fixed example address, because restaurant_test may hold any number of owners.
 * PERMANENT DATA: each run leaves its own 6 throw-away ingredients (archived at the end through IngredientsService,
 * after an ownership check) with their movements, alerts and events, because the runtime role cannot delete them.
 * Isolation (F17 integration, Gate 3): a capacity preflight refuses to start without room for the 6 ingredients, and
 * the reconciler test scans only this run's ingredients (see scopedReconciler); it asserts that no other fixture's
 * alert changes. The relay tests run the unchanged production relay while a separate transaction holds FOR UPDATE row
 * locks on every other PENDING event (see withOtherEventsLocked): the claim's FOR UPDATE SKIP LOCKED skips them, so no
 * other test's or run's event is claimed, published or superseded, and nothing is written to them. A foreign message
 * reaching the stub fails the test, and every other event must be byte-for-byte unchanged afterwards.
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
import {
  archiveThroughService,
  assertIngredientCapacity,
  assertNoUntrackedRunIngredients,
  assertRetainedArchivedWithoutOpenAlerts,
  type CleanupStep,
  connectIsolated,
  type OwnedIngredient,
  ownedIngredients,
  runCleanup,
} from './isolated-db.ts';

const RUN = `zz-f17-${randomBytes(4).toString('hex')}`;
/** Number of ingredient() calls below; checked against the service limit before anything is created. */
const RUN_INGREDIENTS = 6;
const NO_ROW = '00000000-0000-7000-8000-000000000000';
const config = {
  get: (key: string) => (key === 'STOCK_EMAIL_ENABLED' ? true : 'test'),
} as unknown as ConfigService<AppConfig, true>;

describe('F17 stock alerts (restaurant_app @ restaurant_test)', () => {
  let prisma: PrismaClient;
  /** Set only once a client really exists, so afterAll can tell a partial beforeAll apart. */
  let connected: PrismaClient | undefined;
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
  /** Every outbox event that does not belong to this ingredient (other tests and other runs), in full. */
  const otherEvents = (ingredientId: string) =>
    prisma.notificationOutbox.findMany({
      where: { alert: { ingredientId: { not: ingredientId } } },
      orderBy: { id: 'asc' },
    });
  /**
   * Runs `work` while a separate transaction holds FOR UPDATE row locks on every PENDING event that does not belong to
   * this ingredient. The relay's claim (production SQL, unchanged) selects with FOR UPDATE SKIP LOCKED, so it skips
   * exactly those rows and nothing is written to them; claim, lease, review and fencing of this test's events remain
   * real PostgreSQL. The locks are released (by committing the read-only transaction) once `work` has finished.
   */
  async function withOtherEventsLocked<T>(ingredientId: string, work: () => Promise<T>): Promise<T> {
    let markLocked: () => void = () => undefined;
    const locked = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`
          SELECT o.id FROM notification_outbox o JOIN stock_alerts a ON a.id = o.alert_id
           WHERE o.status = 'PENDING' AND a.ingredient_id <> ${ingredientId}::uuid
           FOR UPDATE OF o`;
        markLocked();
        await released;
      },
      { maxWait: 5_000, timeout: 60_000 },
    );
    try {
      await Promise.race([locked, holder]);
      return await work();
    } finally {
      release();
      await holder;
    }
  }
  /**
   * The real reconciler, whose ingredient scan sees only this run's ingredients. Every selection path of reconcile()
   * was checked: (1) the batch scan is this.prisma.ingredient.findMany - scoped here; (2) correct(id) locks with raw
   * SQL "WHERE id = <id> FOR UPDATE SKIP LOCKED", only for an id returned by that scan; (3) syncStockAlerts(tx, [id])
   * reads and writes only rows of that id. No raw query selects ingredients by itself, so the scope does not depend
   * on the extension reaching the interactive transaction. Locks, SKIP LOCKED and transactions remain real PostgreSQL.
   */
  function scopedReconciler() {
    const scoped = prisma.$extends({
      query: {
        ingredient: {
          findMany: ({ args, query }) =>
            query({ ...args, where: { AND: [args.where ?? {}, { id: { in: [...created] } }] } }),
        },
      },
    });
    return new StockAlertReconciler(scoped as unknown as PrismaService, config);
  }
  /** Alerts of every other fixture, to prove that this run changed none of them. */
  const foreignAlerts = () =>
    prisma.stockAlert.findMany({
      where: { ingredientId: { notIn: [...created] } },
      select: { id: true, openKey: true, severity: true, version: true, resolvedAt: true },
      orderBy: { id: 'asc' },
    });

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    prisma = await connectIsolated();
    connected = prisma;
    ingredients = new IngredientsService(prisma as unknown as PrismaService);
    inventory = new InventoryService(prisma as unknown as PrismaService);
    await assertIngredientCapacity(prisma, RUN_INGREDIENTS, 'F17');
    const user = await prisma.user.findFirstOrThrow({ select: { id: true }, orderBy: { createdAt: 'asc' } });
    actor = { id: user.id, fullName: 'Test', email: 'owner@example.com', role: 'OWNER', sessionId: 'x' };
  }, 60_000);

  afterAll(async () => {
    let owned: OwnedIngredient[] = [];
    const steps: CleanupStep[] =
      connected === undefined
        ? []
        : [
            {
              name: 'ingredient ownership',
              run: async () => {
                owned = await ownedIngredients(prisma, created, RUN);
              },
            },
            {
              name: 'archive ingredients',
              after: ['ingredient ownership'],
              run: () => archiveThroughService(ingredients, owned, actor),
            },
            {
              name: 'verify cleanup',
              after: ['archive ingredients'],
              run: async () => {
                await assertNoUntrackedRunIngredients(prisma, RUN, created);
                await assertRetainedArchivedWithoutOpenAlerts(prisma, created);
              },
            },
          ];
    await runCleanup('F17', connected, steps);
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
    const reconcile = () => scopedReconciler().reconcile();
    const othersBefore = await foreignAlerts();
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
    expect(await foreignAlerts()).toEqual(othersBefore);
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
    const others = await otherEvents(id);
    const sent: string[] = [];
    const foreign: string[] = [];
    const publish = async (message: StockEmailMessage) => {
      if (!message.ingredient.name.startsWith(RUN)) {
        foreign.push(message.eventId);
        throw new Error('a foreign event reached the publisher');
      }
      sent.push(message.eventId);
      await change(id, 'WASTE', '10'); // would hit the lock timeout if the relay still held a lock
    };
    await withOtherEventsLocked(id, () => Promise.all([relay(publish).run(), relay(publish).run()]));
    const event = (await alertsOf(id))[0]?.events[0];
    expect(sent).toEqual([event?.id]);
    expect(event).toMatchObject({ status: 'PUBLISHED', attempts: 1, leaseToken: null });
    expect(foreign).toEqual([]);
    expect(await otherEvents(id)).toEqual(others);
  });

  it('supersedes an outdated event, and a stale worker cannot overwrite a newer lease', async () => {
    const id = await ingredient('150');
    await change(id, 'WASTE', '100');
    await change(id, 'WASTE', '50');
    await makeDue(id);
    const others = await otherEvents(id);
    const foreign: string[] = [];
    let calls = 0;
    const publish = async (message: StockEmailMessage) => {
      if (!message.ingredient.name.startsWith(RUN)) {
        foreign.push(message.eventId);
        throw new Error('a foreign event reached the publisher');
      }
      calls += 1;
      expect(message.eventType).toBe('inventory.out_of_stock');
      // Another worker takes the lease while this one is still talking to AWS.
      await prisma.notificationOutbox.update({
        where: { id: message.eventId },
        data: { leaseToken: randomUUID(), leaseUntil: new Date(Date.now() + LEASE_MS) },
      });
    };
    await withOtherEventsLocked(id, () => relay(publish).run());
    const events = (await alertsOf(id))[0]?.events ?? [];
    expect(foreign).toEqual([]);
    expect(await otherEvents(id)).toEqual(others);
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
