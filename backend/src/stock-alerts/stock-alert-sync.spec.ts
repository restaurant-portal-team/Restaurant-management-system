import { ConflictException, Logger } from '@nestjs/common';
import { createFakeIngredientsDb, fakeIngredient } from '../../test/support/fake-ingredients-db.js';
import { createFakeInventoryDb, stockIngredient } from '../../test/support/fake-inventory-db.js';
import { createFakeKitchenDb, kitchenIngredient } from '../../test/support/fake-kitchen-db.js';
import { createFakeStockAlertsDb, type FakeStockState } from '../../test/support/fake-stock-alerts-db.js';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import type { Prisma } from '../generated/prisma/client.js';
import { IngredientsService } from '../ingredients/ingredients.service.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { KitchenService } from '../kitchen/kitchen.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { type SyncCause, syncStockAlerts } from './stock-alert-sync.js';

const ID = '0190a000-0000-7000-8000-00000000000a';
const T0 = new Date('2026-12-24T10:00:00Z');
const OWNER: AuthenticatedStaff = {
  id: 'owner-1',
  fullName: 'O',
  email: 'o@example.com',
  role: 'OWNER',
  sessionId: 's',
};

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});

function setup(stock: string, minimum = '100.000') {
  const flour: FakeStockState = {
    id: ID,
    name: 'Flour',
    unit: 'G',
    stockQuantity: stock,
    minimumStock: minimum,
    isArchived: false,
  };
  const db = createFakeStockAlertsDb([flour]);
  let minute = 0;
  const sync = (change: Partial<FakeStockState> = {}, cause: SyncCause = 'STOCK') => {
    Object.assign(flour, change);
    minute += 1;
    const now = new Date(T0.getTime() + minute * 60_000);
    return db.$transaction((tx) => syncStockAlerts(tx as unknown as Prisma.TransactionClient, [ID], cause, now));
  };
  return { db, sync, flour, alerts: db.tables.alerts };
}

describe('syncStockAlerts lifecycle', () => {
  it('HEALTHY (also exactly at the minimum, and minimum 0) opens nothing', async () => {
    const t = setup('100.000');
    await t.sync();
    await t.sync({ stockQuantity: '0.001', minimumStock: '0.000' });
    expect(t.alerts).toHaveLength(0);
  });

  it.each([
    ['99.999', 'LOW_STOCK'],
    ['0.000', 'OUT_OF_STOCK'],
  ])('HEALTHY -> %s opens one unread %s episode', async (stock, severity) => {
    const t = setup(stock);
    await t.sync();
    expect(t.alerts).toMatchObject([{ openKey: ID, severity, version: 1, readAt: null, resolvedAt: null }]);
  });

  it('OUT_OF_STOCK also applies when the minimum is 0', async () => {
    const t = setup('0.000', '0.000');
    await t.sync();
    expect(t.alerts[0]?.severity).toBe('OUT_OF_STOCK');
  });

  it('LOW -> LOW changes nothing', async () => {
    const t = setup('50.000');
    await t.sync();
    const before = structuredClone(t.alerts);
    await t.sync({ stockQuantity: '20.000' });
    expect(t.alerts).toEqual(before);
  });

  it('LOW -> OUT escalates the same episode: new version, unread again', async () => {
    const t = setup('50.000');
    await t.sync();
    Object.assign(t.alerts[0] ?? {}, { readAt: T0, readById: 'owner-1' });
    await t.sync({ stockQuantity: '0.000' });
    expect(t.alerts).toHaveLength(1);
    expect(t.alerts[0]).toMatchObject({ severity: 'OUT_OF_STOCK', version: 2, readAt: null, readById: null });
  });

  it('OUT -> LOW keeps the episode, its version and read state', async () => {
    const t = setup('0.000');
    await t.sync();
    Object.assign(t.alerts[0] ?? {}, { readAt: T0, readById: 'owner-1' });
    await t.sync({ stockQuantity: '5.000' });
    expect(t.alerts).toMatchObject([{ severity: 'LOW_STOCK', version: 1, readAt: T0, resolvedAt: null }]);
  });

  it('recovery resolves the episode and a later low opens a new one', async () => {
    const t = setup('50.000');
    await t.sync();
    await t.sync({ stockQuantity: '100.000' });
    expect(t.alerts[0]).toMatchObject({ openKey: null, resolution: 'STOCK_RECOVERED' });
    await t.sync({ stockQuantity: '10.000' });
    expect(t.alerts).toHaveLength(2);
    expect(t.db.tables.open()).toHaveLength(1);
    expect(new Set(t.alerts.map((a) => a.id)).size).toBe(2);
  });

  it('a minimum change opens and resolves; archive resolves; unarchive while low opens anew', async () => {
    const t = setup('50.000', '10.000');
    await t.sync({ minimumStock: '60.000' }, 'MINIMUM');
    expect(t.db.tables.open()).toHaveLength(1);
    await t.sync({ minimumStock: '50.000' }, 'MINIMUM');
    expect(t.alerts[0]?.resolution).toBe('MINIMUM_CHANGED');
    await t.sync({ minimumStock: '60.000' }, 'MINIMUM');
    await t.sync({ isArchived: true }, 'ARCHIVE');
    expect(t.alerts[1]?.resolution).toBe('ARCHIVED');
    expect(t.db.tables.open()).toHaveLength(0);
    await t.sync({ isArchived: false }, 'ARCHIVE');
    expect(t.alerts).toHaveLength(3);
    expect(t.db.tables.open()).toHaveLength(1);
  });

  it.each(['INITIAL', 'RECONCILE'] as const)(
    '%s opens an in-app episode, and a later escalation still marks it unread',
    async (cause) => {
      const t = setup('50.000');
      await t.sync({}, cause);
      expect(t.db.tables.open()).toHaveLength(1);
      Object.assign(t.alerts[0] ?? {}, { readAt: T0, readById: 'owner-1' });
      await t.sync({ stockQuantity: '0.000' });
      expect(t.alerts).toMatchObject([{ severity: 'OUT_OF_STOCK', version: 2, readAt: null }]);
    },
  );

  it('OUT -> LOW -> OUT re-escalates the same episode and shows it unread again', async () => {
    const t = setup('0.000');
    await t.sync({}, 'INITIAL');
    Object.assign(t.alerts[0] ?? {}, { readAt: T0, readById: 'owner-1' });
    await t.sync({ stockQuantity: '5.000' });
    await t.sync({ stockQuantity: '0.000' });
    expect(t.alerts).toHaveLength(1);
    expect(t.alerts[0]).toMatchObject({ severity: 'OUT_OF_STOCK', version: 2, readAt: null, readById: null });
  });

  it('Maintenance Phase 2: writes no e-mail outbox event and makes no network call', async () => {
    const t = setup('50.000');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    // The fake client has no notificationOutbox model: any outbox read or write would throw here.
    expect('notificationOutbox' in t.db.client).toBe(false);
    await t.sync();
    await t.sync({ stockQuantity: '0.000' });
    await t.sync({ stockQuantity: '200.000' });
    expect(t.alerts[0]).toMatchObject({ resolution: 'STOCK_RECOVERED' });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('inventory paths write stock and alert together', () => {
  const inventory = () => {
    const flour = stockIngredient({ id: ID, stockQuantity: '150.000', minimumStock: '100.000' });
    const db = createFakeInventoryDb([flour]);
    const service = new InventoryService(db as unknown as PrismaService);
    let key = 0;
    const adjust = (body: { type: 'STOCK_IN' | 'WASTE' | 'ADJUSTMENT'; quantity?: string; countedStock?: string }) => {
      const row = db.ingredients[0];
      key += 1;
      return service.adjust(
        {
          ingredientId: ID,
          reason: 'test',
          expectedStock: row?.stockQuantity ?? '',
          expectedStockVersion: row?.stockVersion.toString() ?? '',
          ...body,
        },
        `0190a000-0000-4000-8000-${String(key).padStart(12, '0')}`,
        OWNER,
      );
    };
    return { db, adjust };
  };

  it('waste, correction and restock follow the lifecycle', async () => {
    const { db, adjust } = inventory();
    await adjust({ type: 'WASTE', quantity: '60' });
    expect(db.alertTables.open()).toMatchObject([{ severity: 'LOW_STOCK' }]);
    await adjust({ type: 'ADJUSTMENT', countedStock: '0' });
    expect(db.alertTables.open()).toMatchObject([{ severity: 'OUT_OF_STOCK', version: 2 }]);
    await adjust({ type: 'STOCK_IN', quantity: '100' });
    expect(db.alertTables.open()).toHaveLength(0);
    expect(db.alertTables.alerts[0]).toMatchObject({ resolution: 'STOCK_RECOVERED' });
    expect(db.movements).toHaveLength(3);
  });

  it('a failing alert write rolls back stock, movement and alert', async () => {
    const { db, adjust } = inventory();
    db.alertTables.failures.alert.push(new Error('disk full'));
    await expect(adjust({ type: 'WASTE', quantity: '60' })).rejects.toThrow('disk full');
    expect(db.ingredients[0]).toMatchObject({ stockQuantity: '150.000', stockVersion: 0n });
    expect(db.movements).toHaveLength(0);
    expect(db.alertTables.alerts).toHaveLength(0);
  });

  it('ingredient create, minimum change, archive and unarchive', async () => {
    const db = createFakeIngredientsDb([fakeIngredient({ id: ID, stockQuantity: '50.000', minimumStock: '10.000' })]);
    const service = new IngredientsService(db as unknown as PrismaService);
    await service.create({ name: 'Sugar', unit: 'G', minimumStock: '5' }, OWNER);
    expect(db.alertTables.open()).toMatchObject([{ severity: 'OUT_OF_STOCK' }]);

    await service.update(ID, { minimumStock: '80' }, OWNER);
    expect(db.alertTables.open().find((x) => x.ingredientId === ID)).toMatchObject({ severity: 'LOW_STOCK' });
    await service.update(ID, { name: 'Renamed' }, OWNER);
    expect(db.alertTables.open()).toHaveLength(2);
    await service.update(ID, { isArchived: true }, OWNER);
    expect(db.alertTables.open()).toHaveLength(1);
    await service.update(ID, { isArchived: false }, OWNER);
    expect(db.alertTables.open()).toHaveLength(2);
    expect(db.alertTables.alerts.filter((a) => a.ingredientId === ID)).toHaveLength(2);
  });

  it('an order deduction opens alerts for every ingredient that became low, and none if it is refused', async () => {
    const [a, b, c] = [
      kitchenIngredient({ stock: '100.000', minimumStock: '90.000' }),
      kitchenIngredient({ stock: '20.000', minimumStock: '5.000' }),
      kitchenIngredient({ stock: '500.000', minimumStock: '5.000' }),
    ];
    const db = createFakeKitchenDb({
      tables: [{ id: 't', number: 1, label: null }],
      ingredients: [a, b, c],
      users: ['cook'],
    });
    const service = new KitchenService(db as unknown as PrismaService);
    const order = (quantity: string) =>
      db.addOrder({
        tableId: 't',
        items: [{ name: 'Pizza', quantity: 1 }],
        requirements: [a, b, c].map((i) => ({ ingredientId: i.id, quantity })),
      });
    await expect(service.startPreparing(order('25.000').id, 'cook')).rejects.toBeInstanceOf(ConflictException);
    expect(db.alertTables.alerts).toHaveLength(0);

    const accepted = order('20.000');
    await service.startPreparing(accepted.id, 'cook');
    expect(Object.fromEntries(db.alertTables.open().map((x) => [x.ingredientId, x.severity]))).toEqual({
      [a.id]: 'LOW_STOCK',
      [b.id]: 'OUT_OF_STOCK',
    });
    // A repeated accept is a replay: no second deduction or alert change.
    const before = structuredClone(db.alertTables.alerts);
    await service.startPreparing(accepted.id, 'cook');
    expect(db.alertTables.alerts).toEqual(before);
  });

  it('an alert failure during an order deduction leaves the order PENDING and the stock unchanged', async () => {
    const a = kitchenIngredient({ stock: '100.000', minimumStock: '90.000' });
    const db = createFakeKitchenDb({
      tables: [{ id: 't', number: 1, label: null }],
      ingredients: [a],
      users: ['cook'],
    });
    const order = db.addOrder({
      tableId: 't',
      items: [{ name: 'Pizza', quantity: 1 }],
      requirements: [{ ingredientId: a.id, quantity: '20.000' }],
    });
    db.alertTables.failures.alert.push(new Error('disk full'));
    await expect(new KitchenService(db as unknown as PrismaService).startPreparing(order.id, 'cook')).rejects.toThrow();
    expect(db.state.orders[0]?.status).toBe('PENDING');
    expect(db.state.ingredients[0]?.stock).toBe('100.000');
    expect(db.state.movements).toHaveLength(0);
    expect(db.alertTables.alerts).toHaveLength(0);
  });
});
