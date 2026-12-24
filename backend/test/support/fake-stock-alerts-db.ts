/**
 * In-memory stand-in for the F17 tables (stock_alerts, notification_outbox) and the query shapes used by
 * syncStockAlerts, StockAlertsService, StockAlertReconciler and OutboxRelayService. It enforces the unique indexes, the
 * foreign key to ingredients and the CHECK constraints of the F17 migration, so a wrong write fails here as well.
 * Real locks, SKIP LOCKED and constraints are verified in test/db-isolated/f17-stock-alerts.db-spec.ts (Gate 3).
 */
import { randomUUID } from 'node:crypto';

export type FakeSeverity = 'LOW_STOCK' | 'OUT_OF_STOCK';

/** What the alert code reads from an ingredient. */
export interface FakeStockState {
  id: string;
  name: string;
  unit: string;
  stockQuantity: string;
  minimumStock: string;
  isArchived: boolean;
}

export interface FakeAlert {
  id: string;
  ingredientId: string;
  openKey: string | null;
  severity: FakeSeverity;
  version: number;
  openedAt: Date;
  severityChangedAt: Date;
  readAt: Date | null;
  readById: string | null;
  resolvedAt: Date | null;
  resolution: 'STOCK_RECOVERED' | 'MINIMUM_CHANGED' | 'ARCHIVED' | null;
}

export interface FakeOutboxEvent {
  id: string;
  alertId: string;
  severity: FakeSeverity;
  status: 'PENDING' | 'PUBLISHED' | 'SUPERSEDED' | 'FAILED';
  attempts: number;
  activatedAt: Date;
  availableAt: Date;
  leaseToken: string | null;
  leaseUntil: Date | null;
  lastOutcomeCode: string | null;
  publishedAt: Date | null;
  createdAt: Date;
}

type Where = Record<string, unknown>;
type Row = Record<string, unknown>;

function matches(row: object, where: Where): boolean {
  return Object.entries(where).every(([key, condition]) => {
    const value = (row as Row)[key];
    if (condition === undefined) return true;
    if (condition === null || typeof condition !== 'object') return value === condition;
    const c = condition as { in?: unknown[]; not?: null; gt?: string };
    if (c.in !== undefined) return c.in.includes(value);
    if ('not' in c) return value !== null;
    if (c.gt !== undefined) return String(value) > c.gt;
    throw new Error(`fake: unsupported condition on ${key}`);
  });
}

function assign(row: object, data: Row): void {
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    const target = row as Row;
    if (typeof value === 'object' && value !== null && 'increment' in value) {
      target[key] = Number(target[key]) + (value as { increment: number }).increment;
    } else target[key] = value;
  }
}

const violation = (name: string) => new Error(`violates check constraint "${name}"`);
const unique = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

export function createFakeAlertTables(ingredients: () => FakeStockState[]) {
  const alerts: FakeAlert[] = [];
  const outbox: FakeOutboxEvent[] = [];
  /** Injected failures, consumed one by one. */
  const failures: { alert: Error[]; outbox: Error[] } = { alert: [], outbox: [] };
  const step = (kind: keyof typeof failures) => {
    const error = failures[kind].shift();
    if (error) throw error;
  };

  const checkAlert = (a: FakeAlert) => {
    if (!ingredients().some((i) => i.id === a.ingredientId)) throw new Error('fake FK stock_alerts.ingredient_id');
    const openOk = a.resolvedAt === null ? a.openKey === a.ingredientId : a.openKey === null;
    if (!openOk) throw violation('stock_alerts_open_key_state_chk');
    if ((a.resolvedAt === null) !== (a.resolution === null)) throw violation('stock_alerts_resolution_pair_chk');
    if ((a.readAt === null) !== (a.readById === null)) throw violation('stock_alerts_read_pair_chk');
    if (a.version <= 0) throw violation('stock_alerts_version_positive_chk');
    if (a.openKey !== null && alerts.some((o) => o !== a && o.openKey === a.openKey)) throw unique();
  };
  const checkEvent = (e: FakeOutboxEvent) => {
    if (!alerts.some((a) => a.id === e.alertId)) throw new Error('fake FK notification_outbox.alert_id');
    if ((e.status === 'PUBLISHED') !== (e.publishedAt !== null))
      throw violation('notification_outbox_published_pair_chk');
    if ((e.leaseToken === null) !== (e.leaseUntil === null)) throw violation('notification_outbox_lease_pair_chk');
    if (e.leaseToken !== null && e.status !== 'PENDING') throw violation('notification_outbox_lease_pending_chk');
    if (e.lastOutcomeCode !== null && !/^[A-Za-z0-9_]{1,64}$/.test(e.lastOutcomeCode)) {
      throw violation('notification_outbox_outcome_format_chk');
    }
    if (outbox.some((o) => o !== e && o.alertId === e.alertId && o.severity === e.severity)) throw unique();
  };
  // Every method settles asynchronously, like Prisma.
  const run = <T>(fn: () => T): Promise<T> => Promise.resolve().then(fn);

  const alertView = (a: FakeAlert) => ({ ...a, ingredient: { ...ingredients().find((i) => i.id === a.ingredientId) } });

  const stockAlert = {
    findMany: ({ where }: { where: Where }) =>
      run(() =>
        alerts
          .filter((a) => matches(a, where))
          .sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime() || (a.id < b.id ? -1 : 1))
          .map(alertView),
      ),
    create: ({ data }: { data: Partial<FakeAlert> }) =>
      run(() => {
        step('alert');
        const now = new Date();
        const row: FakeAlert = {
          id: randomUUID(),
          ingredientId: '',
          openKey: null,
          severity: 'LOW_STOCK',
          version: 1,
          openedAt: now,
          severityChangedAt: now,
          readAt: null,
          readById: null,
          resolvedAt: null,
          resolution: null,
          ...data,
        };
        checkAlert(row);
        alerts.push(row);
        return { id: row.id };
      }),
    update: ({ where, data }: { where: { id: string }; data: Row }) =>
      run(() => {
        step('alert');
        const row = alerts.find((a) => a.id === where.id);
        if (!row) throw Object.assign(new Error('No record found'), { code: 'P2025' });
        assign(row, data);
        checkAlert(row);
        return { id: row.id };
      }),
    updateMany: ({ where, data }: { where: Where; data: Row }) =>
      run(() => {
        step('alert');
        const hits = alerts.filter((a) => matches(a, where));
        for (const row of hits) {
          assign(row, data);
          checkAlert(row);
        }
        return { count: hits.length };
      }),
  };

  const notificationOutbox = {
    findUnique: ({ where }: { where: { alertId_severity: { alertId: string; severity: FakeSeverity } } }) =>
      run(() => {
        const { alertId, severity } = where.alertId_severity;
        const row = outbox.find((e) => e.alertId === alertId && e.severity === severity);
        return row ? { ...row } : null;
      }),
    create: ({ data }: { data: Partial<FakeOutboxEvent> }) =>
      run(() => {
        step('outbox');
        const now = new Date();
        const row: FakeOutboxEvent = {
          id: randomUUID(),
          alertId: '',
          severity: 'LOW_STOCK',
          status: 'PENDING',
          attempts: 0,
          activatedAt: now,
          availableAt: now,
          leaseToken: null,
          leaseUntil: null,
          lastOutcomeCode: null,
          publishedAt: null,
          createdAt: now,
          ...data,
        };
        checkEvent(row);
        outbox.push(row);
        return { id: row.id };
      }),
    updateMany: ({ where, data }: { where: Where; data: Row }) =>
      run(() => {
        step('outbox');
        const hits = outbox.filter((e) => matches(e, where));
        for (const row of hits) {
          assign(row, data);
          checkEvent(row);
        }
        return { count: hits.length };
      }),
  };

  return {
    alerts,
    outbox,
    failures,
    models: { stockAlert, notificationOutbox },
    /** ingredient.findMany as syncStockAlerts calls it (where id in ..., ordered by id). */
    findStockStates: (where: Where) =>
      ingredients()
        .filter((i) => matches(i, where))
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((i) => ({ ...i })),
    open: () => alerts.filter((a) => a.openKey !== null),
    snapshot: () => ({ alerts: alerts.map((a) => ({ ...a })), outbox: outbox.map((e) => ({ ...e })) }),
    restore(state: { alerts: FakeAlert[]; outbox: FakeOutboxEvent[] }) {
      alerts.splice(0, alerts.length, ...state.alerts);
      outbox.splice(0, outbox.length, ...state.outbox);
    },
  };
}

export type FakeAlertTables = ReturnType<typeof createFakeAlertTables>;

/**
 * Stand-alone fake for the alert service, reconciler and relay: ingredients, users and the F17 tables. Transactions run
 * one at a time with rollback. The raw statements of the three classes are recognised by their text.
 */
export function createFakeStockAlertsDb(
  ingredients: FakeStockState[] = [],
  users: { id: string; email: string; role: string; isActive: boolean }[] = [],
) {
  const tables = createFakeAlertTables(() => ingredients);
  /** Ingredient ids another transaction holds: FOR UPDATE SKIP LOCKED skips them. */
  const lockedElsewhere = new Set<string>();
  const sql: string[] = [];
  let transactions = 0;

  const $executeRaw = (strings: TemplateStringsArray) => {
    sql.push(strings.join('$?').replace(/\s+/g, ' ').trim());
    return Promise.resolve(0);
  };
  const $queryRaw = (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
    const statement = strings.join('$?').replace(/\s+/g, ' ').trim();
    sql.push(statement);
    return Promise.resolve().then(() => {
      if (statement.startsWith('UPDATE notification_outbox')) {
        const [token, leaseUntil, now] = values as [string, Date, Date];
        const event = tables.outbox
          .filter(
            (e) => e.status === 'PENDING' && e.availableAt <= now && (e.leaseUntil === null || e.leaseUntil < now),
          )
          .sort((a, b) => a.availableAt.getTime() - b.availableAt.getTime())[0];
        if (event === undefined) return [];
        Object.assign(event, { leaseToken: token, leaseUntil, attempts: event.attempts + 1 });
        return [
          {
            id: event.id,
            alert_id: event.alertId,
            severity: event.severity,
            attempts: event.attempts,
            activated_at: event.activatedAt,
          },
        ];
      }
      if (statement.includes('FROM ingredients') && statement.includes('SKIP LOCKED')) {
        const id = values[0] as string;
        return ingredients.some((i) => i.id === id) && !lockedElsewhere.has(id) ? [{ id }] : [];
      }
      if (statement.includes('FROM stock_alerts a')) {
        const alert = tables.alerts.find((a) => a.id === values[0]);
        const i = ingredients.find((x) => x.id === alert?.ingredientId);
        if (alert === undefined || i === undefined) return [];
        return [
          {
            severity: alert.severity,
            resolved: alert.resolvedAt !== null,
            name: i.name,
            unit: i.unit,
            stock: i.stockQuantity,
            minimum: i.minimumStock,
            is_archived: i.isArchived,
          },
        ];
      }
      if (statement.includes('FROM stock_alerts')) {
        const ids = values[0] as string[];
        return tables.alerts
          .filter((a) => ids.includes(a.id) && a.openKey !== null && a.readAt === null)
          .map((a) => ({ id: a.id, version: a.version }));
      }
      throw new Error(`fake: unexpected query ${statement}`);
    });
  };

  const client = {
    ...tables.models,
    ingredient: {
      findMany: ({ where = {}, take }: { where?: Where; take?: number }) =>
        Promise.resolve(
          tables
            .findStockStates(where)
            .slice(0, take)
            .map((i) => ({
              ...i,
              stockAlerts: tables.alerts.filter((a) => a.openKey === i.id).map((a) => ({ severity: a.severity })),
            })),
        ),
    },
    user: {
      findMany: ({ where, take }: { where: Where; take: number }) =>
        Promise.resolve(users.filter((u) => matches(u, where)).slice(0, take)),
    },
    $executeRaw,
    $queryRaw,
  };
  let queue: Promise<unknown> = Promise.resolve();
  const $transaction = <T>(fn: (tx: typeof client) => Promise<T>): Promise<T> => {
    const attempt = async () => {
      transactions += 1;
      const state = tables.snapshot();
      try {
        return await fn(client);
      } catch (error: unknown) {
        tables.restore(state);
        throw error;
      }
    };
    const result = queue.then(attempt, attempt);
    queue = result.catch(() => undefined);
    return result;
  };

  return {
    ...client,
    $transaction,
    client,
    ingredients,
    users,
    tables,
    lockedElsewhere,
    sql,
    get transactions(): number {
      return transactions;
    },
  };
}

export type FakeStockAlertsDb = ReturnType<typeof createFakeStockAlertsDb>;
