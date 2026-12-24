import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { createFakeStockAlertsDb, type FakeStockState } from '../../test/support/fake-stock-alerts-db.js';
import type { AppConfig } from '../config/env.validation.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { syncStockAlerts } from '../stock-alerts/stock-alert-sync.js';
import {
  backoffMs,
  EVENT_MAX_AGE_MS,
  EVENTS_PER_RUN,
  LEASE_MS,
  MAX_ATTEMPTS,
  OutboxRelayService,
} from './outbox-relay.service.js';
import { isPlainEmail, type StockEmailMessage } from './stock-email-message.js';
import { PUBLISH_TIMEOUT_MS, SqsPublisher, type SqsSender } from './sqs-publisher.js';

const ID = '0190a000-0000-7000-8000-00000000000a';
const EMAIL = 'owner@example.com';
const OWNER = { id: 'o1', email: EMAIL, role: 'OWNER', isActive: true };
const T0 = new Date('2026-12-24T10:00:00Z');
const MINUTE = 60_000;
let logged: string[];

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  logged = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation((m: unknown) => {
      logged.push(`${level} ${String(m)}`);
    });
  }
});
afterEach(() => {
  vi.useRealTimers();
});

const forward = (ms: number) => vi.setSystemTime(Date.now() + ms);
const configOf = (enabled: boolean, env = 'test') =>
  ({ get: (key: string) => (key === 'STOCK_EMAIL_ENABLED' ? enabled : env) }) as unknown as ConfigService<
    AppConfig,
    true
  >;

function setup(options: { stock?: string; users?: (typeof OWNER)[]; enabled?: boolean } = {}) {
  const flour: FakeStockState = {
    id: ID,
    name: 'Flour',
    unit: 'G',
    stockQuantity: options.stock ?? '50.000',
    minimumStock: '100.000',
    isArchived: false,
  };
  const users = options.users ?? [{ ...OWNER }];
  const db = createFakeStockAlertsDb([flour], users);
  const sent: StockEmailMessage[] = [];
  const publish = vi.fn((message: StockEmailMessage) => {
    sent.push(message);
    return Promise.resolve();
  });
  const relayOf = () =>
    new OutboxRelayService(
      db as unknown as PrismaService,
      { publish } as unknown as SqsPublisher,
      configOf(options.enabled ?? true),
    );
  const change = (stockQuantity: string, over: Partial<FakeStockState> = {}) => {
    Object.assign(flour, { stockQuantity, ...over });
    return db.$transaction((tx) => syncStockAlerts(tx as unknown as Prisma.TransactionClient, [ID], 'STOCK'));
  };
  const event = (severity = 'LOW_STOCK') => {
    const found = db.tables.outbox.find((e) => e.severity === severity);
    if (!found) throw new Error('no event');
    return found;
  };
  return { db, relay: relayOf(), relayOf, publish, sent, change, event, users };
}

describe('OutboxRelayService', () => {
  it('waits for the two-minute delay, then publishes one message and records it', async () => {
    const t = setup();
    await t.change('50.000');
    await expect(t.relay.run()).resolves.toEqual([]);
    forward(2 * MINUTE);
    await expect(t.relay.run()).resolves.toEqual(['published']);
    expect(t.sent).toEqual([
      {
        schemaVersion: 1,
        eventId: t.event().id,
        eventType: 'inventory.low_stock',
        occurredAt: '2026-12-24T10:00:00.000Z',
        expiresAt: '2026-12-25T10:02:00.000Z',
        recipient: { email: EMAIL },
        ingredient: {
          name: 'Flour',
          unit: 'G',
          stockQuantity: '50.000',
          minimumStock: '100.000',
          snapshotAt: '2026-12-24T10:02:00.000Z',
        },
      },
    ]);
    expect(t.event()).toMatchObject({ status: 'PUBLISHED', leaseToken: null, attempts: 1 });
    await expect(t.relay.run()).resolves.toEqual([]);
  });

  it('a mistake corrected within the delay sends nothing', async () => {
    const t = setup();
    await t.change('50.000');
    await t.change('200.000');
    forward(2 * MINUTE);
    await expect(t.relay.run()).resolves.toEqual(['superseded']);
    expect(t.publish).not.toHaveBeenCalled();
    expect(t.event()).toMatchObject({ status: 'SUPERSEDED', lastOutcomeCode: 'ALERT_RESOLVED', leaseToken: null });
  });

  it('LOW then OUT within the delay sends only the OUT email', async () => {
    const t = setup();
    await t.change('50.000');
    await t.change('0.000');
    forward(2 * MINUTE);
    await expect(t.relay.run()).resolves.toEqual(['superseded', 'published']);
    expect(t.sent.map((m) => [m.eventType, m.ingredient.stockQuantity])).toEqual([['inventory.out_of_stock', '0.000']]);
    expect(t.event()).toMatchObject({ status: 'SUPERSEDED', lastOutcomeCode: 'SEVERITY_CHANGED' });
  });

  it('never turns an OUT event into a LOW email; the superseded event is reactivated by the next OUT', async () => {
    const t = setup();
    await t.change('0.000');
    const { id } = t.event('OUT_OF_STOCK');
    await t.change('5.000');
    forward(2 * MINUTE);
    await expect(t.relay.run()).resolves.toEqual(['superseded']);
    await t.change('0.000');
    forward(2 * MINUTE);
    await expect(t.relay.run()).resolves.toEqual(['published']);
    expect(t.sent).toMatchObject([{ eventId: id, eventType: 'inventory.out_of_stock' }]);
    // Published is final for this episode.
    await t.change('5.000');
    await t.change('0.000');
    forward(10 * MINUTE);
    await expect(t.relay.run()).resolves.toEqual([]);
  });

  it('does not publish when the stock disagrees with the episode or the ingredient is archived', async () => {
    const t = setup();
    await t.change('50.000');
    Object.assign(t.db.ingredients[0] ?? {}, { stockQuantity: '300.000' }); // direct database edit, not reconciled yet
    forward(2 * MINUTE);
    await t.relay.run();
    expect(t.event().lastOutcomeCode).toBe('SEVERITY_CHANGED');

    const u = setup();
    await u.change('50.000');
    Object.assign(u.db.ingredients[0] ?? {}, { isArchived: true });
    forward(2 * MINUTE);
    await u.relay.run();
    expect(u.event().lastOutcomeCode).toBe('INGREDIENT_ARCHIVED');
    expect(t.publish).not.toHaveBeenCalled();
    expect(u.publish).not.toHaveBeenCalled();
  });

  it('reads the owner email at publication time, ignoring inactive owners and other roles', async () => {
    const t = setup({
      users: [
        { ...OWNER },
        { id: 'o2', email: 'old@example.com', role: 'OWNER', isActive: false },
        { id: 'c', email: 'cook@example.com', role: 'KITCHEN_STAFF', isActive: true },
      ],
    });
    await t.change('50.000');
    Object.assign(t.users[0] ?? {}, { email: 'new-owner@example.com' });
    forward(2 * MINUTE);
    await t.relay.run();
    expect(t.sent[0]?.recipient).toEqual({ email: 'new-owner@example.com' });
  });

  it.each([
    ['OWNER_MISSING', [{ ...OWNER, isActive: false }]],
    ['OWNER_AMBIGUOUS', [{ ...OWNER }, { ...OWNER, id: 'o2', email: 'second@example.com' }]],
    ['OWNER_EMAIL_INVALID', [{ ...OWNER, email: 'a@b.example, c@d.example' }]],
  ])('fails closed with %s: nothing is sent, an error is logged, the event is retried', async (code, users) => {
    const t = setup({ users });
    await t.change('50.000');
    forward(2 * MINUTE);
    await expect(t.relay.run()).resolves.toEqual(['deferred']);
    expect(t.publish).not.toHaveBeenCalled();
    expect(t.event()).toMatchObject({ status: 'PENDING', lastOutcomeCode: code, leaseToken: null });
    expect(logged.some((l) => l.startsWith('error') && l.includes(`code=${code}`))).toBe(true);
    expect(logged.join('\n')).not.toMatch(/@/);

    t.users.splice(0, t.users.length, { ...OWNER });
    forward(MINUTE);
    await expect(t.relay.run()).resolves.toEqual(['published']);
  });

  it('while disabled it touches neither the outbox nor AWS; enabling later drops obsolete events only', async () => {
    const off = setup({ enabled: false });
    await off.change('50.000');
    forward(5 * MINUTE);
    await expect(off.relay.run()).resolves.toEqual([]);
    expect(off.event()).toMatchObject({ status: 'PENDING', attempts: 0 });
    expect(off.publish).not.toHaveBeenCalled();

    const on = setup();
    await on.change('50.000');
    forward(EVENT_MAX_AGE_MS + MINUTE);
    await expect(on.relay.run()).resolves.toEqual(['superseded']);
    expect(on.event().lastOutcomeCode).toBe('EXPIRED');
    expect(on.publish).not.toHaveBeenCalled();
    // A new escalation of the same, still open episode is current and is sent.
    await on.change('0.000');
    forward(2 * MINUTE);
    await expect(on.relay.run()).resolves.toEqual(['published']);
  });

  it('a failed publication keeps the event id, backs off, and does not touch stock or alerts', async () => {
    const t = setup();
    await t.change('50.000');
    const before = structuredClone([t.db.ingredients, t.db.tables.alerts]);
    t.publish.mockRejectedValueOnce(Object.assign(new Error(`to ${EMAIL}`), { name: 'TimeoutError' }));
    forward(2 * MINUTE);
    await expect(t.relay.run()).resolves.toEqual(['deferred']);
    const { id, availableAt } = t.event();
    expect(t.event()).toMatchObject({ status: 'PENDING', lastOutcomeCode: 'TimeoutError', leaseToken: null });
    expect(availableAt.getTime()).toBeGreaterThanOrEqual(Date.now() + MINUTE / 2);
    expect([t.db.ingredients, t.db.tables.alerts]).toEqual(before);
    await expect(t.relay.run()).resolves.toEqual([]);
    forward(MINUTE);
    await expect(t.relay.run()).resolves.toEqual(['published']);
    expect(t.sent[0]?.eventId).toBe(id);
    expect(logged.join('\n')).not.toMatch(/example\.com|Flour/);
  });

  it('gives up visibly after the last attempt', async () => {
    const t = setup();
    await t.change('50.000');
    t.publish.mockRejectedValue(Object.assign(new Error('no'), { name: 'AccessDenied' }));
    const results: unknown[] = [];
    for (let n = 0; n < MAX_ATTEMPTS; n += 1) {
      forward(61 * MINUTE);
      results.push(...(await t.relay.run()));
    }
    expect(results.at(-1)).toBe('failed');
    expect(t.event()).toMatchObject({ status: 'FAILED', attempts: MAX_ATTEMPTS, lastOutcomeCode: 'AccessDenied' });
    expect(logged.some((l) => l.includes('stock_email_failed_permanently'))).toBe(true);
    forward(100 * MINUTE);
    await expect(t.relay.run()).resolves.toEqual([]);
  });

  it('two workers never publish the same event at the same time', async () => {
    const t = setup();
    await t.change('50.000');
    forward(2 * MINUTE);
    const results = await Promise.all([t.relay.run(), t.relayOf().run()]);
    expect(results.flat()).toEqual(['published']);
    expect(t.publish).toHaveBeenCalledTimes(1);
  });

  it('a worker whose lease expired cannot overwrite the newer worker (fencing), and the event id stays the same', async () => {
    const t = setup();
    await t.change('50.000');
    forward(2 * MINUTE);
    const newer = t.relayOf();
    let newerResult: unknown;
    t.publish.mockImplementationOnce(async () => {
      // The first worker hangs in the AWS call beyond its lease; the second one takes over and succeeds.
      forward(LEASE_MS + 1_000);
      newerResult = await newer.run();
      throw Object.assign(new Error('late'), { name: 'TimeoutError' });
    });
    await expect(t.relay.run()).resolves.toEqual(['lease_lost']);
    expect(newerResult).toEqual(['published']);
    expect(t.event()).toMatchObject({ status: 'PUBLISHED', attempts: 2, lastOutcomeCode: null });
    expect(t.publish.mock.calls.map(([m]) => m.eventId)).toEqual([t.event().id, t.event().id]);
  });

  it('an event claimed too often by crashing workers ends as FAILED', async () => {
    const t = setup();
    await t.change('50.000');
    Object.assign(t.event(), { attempts: MAX_ATTEMPTS });
    forward(2 * MINUTE);
    await expect(t.relay.run()).resolves.toEqual(['failed']);
    expect(t.event().lastOutcomeCode).toBe('ATTEMPTS_EXHAUSTED');
    expect(t.publish).not.toHaveBeenCalled();
  });

  it('limits the events per run', async () => {
    const t = setup();
    const ids = Array.from(
      { length: EVENTS_PER_RUN + 3 },
      (_, n) => `0190a000-0000-7000-8000-1${String(n).padStart(11, '0')}`,
    );
    const [flour] = t.db.ingredients;
    if (!flour) throw new Error('setup');
    t.db.ingredients.push(...ids.map((id) => ({ ...flour, id })));
    await t.db.$transaction((tx) => syncStockAlerts(tx as unknown as Prisma.TransactionClient, ids, 'STOCK'));
    forward(2 * MINUTE);
    expect(await t.relay.run()).toHaveLength(EVENTS_PER_RUN);
    expect(await t.relay.run()).toHaveLength(3);
  });

  it('starts only when enabled, and never in tests', async () => {
    const start = (enabled: boolean, env: string) => {
      const relay = new OutboxRelayService({} as PrismaService, {} as SqsPublisher, configOf(enabled, env));
      relay.onApplicationBootstrap();
      const timers = vi.getTimerCount();
      return relay.onModuleDestroy().then(() => timers);
    };
    await expect(start(false, 'production')).resolves.toBe(0);
    await expect(start(true, 'test')).resolves.toBe(0);
    await expect(start(true, 'production')).resolves.toBe(1);
    expect(logged).toContain('log stock_email_disabled');
  });
});

describe('backoffMs', () => {
  it('doubles from one minute up to one hour with jitter in the upper half', () => {
    expect([1, 2, 6, 7, 12].map((n) => backoffMs(n, () => 1) / MINUTE)).toEqual([1, 2, 32, 60, 60]);
    expect(backoffMs(3, () => 0) / MINUTE).toBe(2);
  });
});

describe('isPlainEmail', () => {
  it('accepts one plain address only', () => {
    for (const ok of ['a@b.co', 'first.last+tag@sub.example.com']) expect(isPlainEmail(ok)).toBe(true);
    for (const bad of ['', 'a@b', 'a b@c.de', 'a@b.co,c@d.ef', 'X <a@b.co>', 'a@b.co\nBcc: x@y.z']) {
      expect(isPlainEmail(bad), bad).toBe(false);
    }
  });
});

describe('SqsPublisher', () => {
  it('sends the JSON message to the configured queue with a bounded timeout', async () => {
    const send = vi.fn<(command: { input: unknown }, options: { abortSignal: AbortSignal }) => Promise<object>>();
    send.mockResolvedValue({});
    const url = 'https://sqs.eu-west-1.amazonaws.com/000000000000/q';
    class TestPublisher extends SqsPublisher {
      protected override sender(): SqsSender {
        return { send } as unknown as SqsSender;
      }
    }
    const publisher = new TestPublisher({ get: () => url } as unknown as ConfigService<AppConfig, true>);
    await publisher.publish({ schemaVersion: 1, eventId: 'e' } as StockEmailMessage);
    const [command, options] = send.mock.calls[0] ?? [];
    expect(command?.input).toEqual({
      QueueUrl: url,
      MessageBody: '{"schemaVersion":1,"eventId":"e"}',
    });
    expect(options?.abortSignal).toBeInstanceOf(AbortSignal);
    expect(PUBLISH_TIMEOUT_MS).toBeLessThan(LEASE_MS / 2);
    publisher.onModuleDestroy();
  });
});
