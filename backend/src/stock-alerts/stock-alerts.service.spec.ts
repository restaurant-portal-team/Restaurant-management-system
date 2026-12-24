import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { createFakeStockAlertsDb, type FakeStockState } from '../../test/support/fake-stock-alerts-db.js';
import type { AppConfig } from '../config/env.validation.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { RECONCILE_BATCH, StockAlertReconciler } from './stock-alert-reconciler.js';
import { StockAlertsService } from './stock-alerts.service.js';

const uuid = (n: number) => `0190a000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const item = (n: number, stockQuantity: string, over: Partial<FakeStockState> = {}): FakeStockState => ({
  id: uuid(n),
  name: `Item ${String(n)}`,
  unit: 'G',
  stockQuantity,
  minimumStock: '100.000',
  isArchived: false,
  ...over,
});
const config = { get: () => 'test' } as unknown as ConfigService<AppConfig, true>;
let logged: string[];

beforeEach(() => {
  logged = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation((m: unknown) => {
      logged.push(String(m));
    });
  }
});

function setup(rows: FakeStockState[]) {
  const db = createFakeStockAlertsDb(rows);
  return {
    db,
    service: new StockAlertsService(db as unknown as PrismaService),
    reconciler: new StockAlertReconciler(db as unknown as PrismaService, config),
  };
}

describe('StockAlertReconciler', () => {
  it('opens in-app alerts for already low ingredients, without emails, and is idempotent', async () => {
    const t = setup([item(1, '0.000'), item(2, '5.000'), item(3, '100.000'), item(4, '0.000', { isArchived: true })]);
    await expect(t.reconciler.reconcile()).resolves.toBe(2);
    expect(t.db.tables.open().map((a) => a.severity)).toEqual(['OUT_OF_STOCK', 'LOW_STOCK']);
    expect(t.db.tables.outbox).toHaveLength(0);

    const transactions = t.db.transactions;
    await expect(t.reconciler.reconcile()).resolves.toBe(0);
    expect(t.db.transactions).toBe(transactions); // nothing to correct: no transaction, no write
  });

  it('two replicas at the same time open one episode per ingredient', async () => {
    const t = setup([item(1, '0.000'), item(2, '5.000')]);
    const other = new StockAlertReconciler(t.db as unknown as PrismaService, config);
    await Promise.all([t.reconciler.reconcile(), other.reconcile()]);
    expect(t.db.tables.alerts).toHaveLength(2);
  });

  it('skips a row another transaction holds and corrects it in the next run', async () => {
    const t = setup([item(1, '0.000')]);
    t.db.lockedElsewhere.add(uuid(1));
    await expect(t.reconciler.reconcile()).resolves.toBe(0);
    t.db.lockedElsewhere.clear();
    await expect(t.reconciler.reconcile()).resolves.toBe(1);
  });

  it('resolves, escalates (with an email event) and archives after direct database changes', async () => {
    const rows = [item(1, '5.000'), item(2, '5.000'), item(3, '5.000')];
    const t = setup(rows);
    await t.reconciler.reconcile();
    Object.assign(rows[0] ?? {}, { stockQuantity: '500.000' });
    Object.assign(rows[1] ?? {}, { stockQuantity: '0.000' });
    Object.assign(rows[2] ?? {}, { isArchived: true });
    await expect(t.reconciler.reconcile()).resolves.toBe(3);
    expect(t.db.tables.alerts.map((a) => a.resolution)).toEqual(['STOCK_RECOVERED', null, 'ARCHIVED']);
    expect(t.db.tables.outbox.map((e) => e.severity)).toEqual(['OUT_OF_STOCK']);
  });

  it('works through more than one batch', async () => {
    const t = setup(Array.from({ length: RECONCILE_BATCH + 5 }, (_, n) => item(n + 1, '0.000')));
    await expect(t.reconciler.reconcile()).resolves.toBe(RECONCILE_BATCH + 5);
  });

  it('stops between ingredients on shutdown and does not start in tests', async () => {
    const t = setup([item(1, '0.000')]);
    t.reconciler.onApplicationBootstrap();
    await t.reconciler.onModuleDestroy();
    await expect(t.reconciler.reconcile()).resolves.toBe(0);
  });
});

describe('StockAlertsService', () => {
  const ready = async (rows: FakeStockState[]) => {
    const t = setup(rows);
    await t.reconciler.reconcile();
    t.db.tables.alerts.forEach((a, n) => (a.openedAt = new Date(Date.UTC(2026, 11, 24, 0, n))));
    return t;
  };

  it('lists OUT before LOW, oldest first, with current stock from the ingredient and matching counts', async () => {
    const rows = [item(1, '5.000'), item(2, '0.000'), item(3, '0.000'), item(4, '100.000')];
    const t = await ready(rows);
    Object.assign(rows[0] ?? {}, { stockQuantity: '4.500' });
    const list = await t.service.list();
    expect(list.alerts.map((a) => [a.ingredientId, a.stockStatus, a.stockQuantity])).toEqual([
      [uuid(2), 'OUT_OF_STOCK', '0.000'],
      [uuid(3), 'OUT_OF_STOCK', '0.000'],
      [uuid(1), 'LOW_STOCK', '4.500'],
    ]);
    expect(list).toMatchObject({ activeCount: 3, unreadCount: 3 });
    await expect(t.service.counts()).resolves.toEqual({ activeCount: 3, unreadCount: 3 });
    expect(Object.keys(list.alerts[0] ?? {}).sort()).toEqual([
      'id',
      'ingredientId',
      'ingredientName',
      'isRead',
      'minimumStock',
      'openedAt',
      'stockQuantity',
      'stockStatus',
      'unit',
      'version',
    ]);
  });

  it('marks only the exact unread open versions; stale, resolved, unknown and repeated requests are ignored', async () => {
    const rows = [item(1, '5.000'), item(2, '5.000'), item(3, '5.000')];
    const t = await ready(rows);
    const [a, b, c] = t.db.tables.alerts;
    if (!a || !b || !c) throw new Error('setup');
    b.version = 2; // escalated after the owner loaded the list
    Object.assign(c, { openKey: null, resolvedAt: new Date(), resolution: 'STOCK_RECOVERED' });
    rows.splice(2, 1, item(3, '500.000'));
    const seen = [a, b, c].map((x) => ({ id: x.id, version: 1 })).concat({ id: uuid(999), version: 1 });

    await expect(t.service.markRead(seen, 'owner-1', 'r1')).resolves.toEqual({
      marked: 1,
      ignored: 3,
      activeCount: 2,
      unreadCount: 1,
    });
    expect(a).toMatchObject({ readById: 'owner-1', openKey: uuid(1) }); // read, but still open
    expect(b.readAt).toBeNull();
    expect(c.readAt).toBeNull();
    await expect(t.service.markRead([{ id: a.id.toUpperCase(), version: 1 }], 'owner-1')).resolves.toMatchObject({
      marked: 0,
      ignored: 1,
    });
    expect(logged.filter((l) => l.startsWith('stock_alerts_read'))).toEqual([
      'stock_alerts_read count=1 actor=owner-1 [r1]',
    ]);
  });

  it('locks in ingredient order with a lock timeout and maps lock conflicts to 503', async () => {
    const t = await ready([item(1, '5.000')]);
    await t.service.markRead([{ id: uuid(5), version: 1 }], 'owner-1');
    expect(t.db.sql.join('\n')).toMatch(/lock_timeout = '3s'[\s\S]*ORDER BY open_key FOR UPDATE/);
    t.db.$transaction = () => Promise.reject(Object.assign(new Error('x'), { code: 'P2034' }));
    await expect(t.service.markRead([{ id: uuid(5), version: 1 }], 'owner-1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
