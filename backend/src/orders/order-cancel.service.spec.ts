import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  alreadyCancelledMessage,
  BUSY_MESSAGE,
  normalizeCancelReason,
  notPendingMessage,
  OrderCancelService,
  REASON_MESSAGE,
} from './order-cancel.service.js';
import type { OrderViewsService } from './order-views.service.js';
import type { OwnerOrderDetail } from './order-views.types.js';

const ORDER = '0190a000-0000-7000-8000-0000000000d1';
const OWNER = '0190a000-0000-7000-8000-000000000001';
const OWNER_2 = '0190a000-0000-7000-8000-000000000009';

type Status = 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';
interface Row {
  id: string;
  orderNumber: number;
  status: Status;
  paymentStatus: 'UNPAID' | 'PAID';
  acceptedAt: Date | null;
  inventoryDeductedAt: Date | null;
  cancelledById: string | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  version: number;
}

let row: Row | undefined;
let sql: string[];
let updates: unknown[];
let failNext: Error | undefined;
let beforeUpdate: (() => void) | undefined;
let logged: string[];
let service: OrderCancelService;

function fakePrisma() {
  const tx = {
    $executeRaw: (s: TemplateStringsArray) => {
      sql.push(s.join('?'));
      return Promise.resolve(0);
    },
    $queryRaw: (s: TemplateStringsArray, ...values: unknown[]) => {
      sql.push(s.join('?').replace(/\s+/g, ' '));
      if (row === undefined || values[0] !== row.id) return Promise.resolve([]);
      return Promise.resolve([
        {
          order_number: row.orderNumber,
          status: row.status,
          cancelled_by_id: row.cancelledById,
          cancel_reason: row.cancelReason,
        },
      ]);
    },
    order: {
      updateMany: (args: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        updates.push(args);
        beforeUpdate?.();
        const w = args.where;
        const r = row;
        if (
          r === undefined ||
          r.id !== w.id ||
          r.status !== w.status ||
          r.acceptedAt !== w.acceptedAt ||
          r.inventoryDeductedAt !== w.inventoryDeductedAt ||
          r.paymentStatus !== w.paymentStatus ||
          r.cancelledAt !== w.cancelledAt
        ) {
          return Promise.resolve({ count: 0 });
        }
        const d = args.data as {
          status: Status;
          cancelledById: string;
          cancelledAt: Date;
          cancelReason: string;
        };
        Object.assign(r, {
          status: d.status,
          cancelledById: d.cancelledById,
          cancelledAt: d.cancelledAt,
          cancelReason: d.cancelReason,
          version: r.version + 1,
        });
        return Promise.resolve({ count: 1 });
      },
    },
  };
  // Transactions run one after another, like callers queued on the order row lock (FOR UPDATE).
  let queue: Promise<unknown> = Promise.resolve();
  const run = async <T>(
    fn: (t: typeof tx) => Promise<T>,
    options: unknown,
  ): Promise<T> => {
    expect(options).toMatchObject({ isolationLevel: 'ReadCommitted' });
    if (failNext !== undefined) {
      const error = failNext;
      failNext = undefined;
      throw error;
    }
    const snapshot = row === undefined ? undefined : { ...row };
    try {
      return await fn(tx);
    } catch (error: unknown) {
      row = snapshot;
      throw error;
    }
  };
  return {
    $transaction: <T>(
      fn: (t: typeof tx) => Promise<T>,
      options: unknown,
    ): Promise<T> => {
      const result = queue.then(() => run(fn, options));
      queue = result.catch(() => undefined);
      return result;
    },
  };
}

const views = {
  detail: (id: string) =>
    Promise.resolve({
      id,
      status: row?.status,
      cancelReason: row?.cancelReason,
    } as unknown as OwnerOrderDetail),
};

function pending(overrides: Partial<Row> = {}): Row {
  return {
    id: ORDER,
    orderNumber: 41,
    status: 'PENDING',
    paymentStatus: 'UNPAID',
    acceptedAt: null,
    inventoryDeductedAt: null,
    cancelledById: null,
    cancelledAt: null,
    cancelReason: null,
    version: 0,
    ...overrides,
  };
}

beforeEach(() => {
  sql = [];
  updates = [];
  logged = [];
  failNext = undefined;
  beforeUpdate = undefined;
  row = pending();
  const capture = (m: unknown) => {
    logged.push(String(m));
  };
  vi.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  service = new OrderCancelService(
    fakePrisma() as unknown as PrismaService,
    views as unknown as OrderViewsService,
  );
});

describe('normalizeCancelReason', () => {
  it('trims, collapses whitespace and applies NFC', () => {
    expect(normalizeCancelReason('  Customer   left  ')).toBe('Customer left');
    expect(normalizeCancelReason('Cafe\u0301 closed')).toBe('Caf\u00e9 closed');
  });

  it.each([
    ['empty', ''],
    ['blank', '    '],
    ['too short after trimming', '  ab  '],
    ['control character', 'line\nbreak'],
    ['tab', 'a\tbcd'],
    ['too long', 'x'.repeat(301)],
  ])('rejects %s with 400', (_, value) => {
    expect(() => normalizeCancelReason(value)).toThrow(
      new BadRequestException(REASON_MESSAGE),
    );
  });

  it('counts code points: 300 emoji are accepted, 301 are refused', () => {
    expect(
      Array.from(normalizeCancelReason('\u{1F600}'.repeat(300))),
    ).toHaveLength(300);
    expect(() => normalizeCancelReason('\u{1F600}'.repeat(301))).toThrow(
      BadRequestException,
    );
    expect(normalizeCancelReason('abc')).toBe('abc');
  });
});

describe('OrderCancelService.cancel', () => {
  it('cancels a PENDING order: lock, conditional update, actor, UTC time, reason, version + 1, audit after commit', async () => {
    const before = Date.now();
    const result = await service.cancel(
      ORDER.toUpperCase(),
      { reason: ' Customer left ' },
      OWNER,
      'req-1',
    );
    expect(result).toEqual({
      order: { id: ORDER, status: 'CANCELLED', cancelReason: 'Customer left' },
      replayed: false,
    });
    expect(row).toMatchObject({
      status: 'CANCELLED',
      cancelledById: OWNER,
      cancelReason: 'Customer left',
      version: 1,
    });
    expect(row?.cancelledAt?.getTime()).toBeGreaterThanOrEqual(before);
    expect(sql[0]).toContain("lock_timeout = '3s'");
    expect(sql[1]).toContain('FOR UPDATE');
    expect(updates).toEqual([
      {
        where: {
          id: ORDER,
          status: 'PENDING',
          acceptedAt: null,
          inventoryDeductedAt: null,
          paymentStatus: 'UNPAID',
          cancelledAt: null,
        },
        data: expect.objectContaining({
          status: 'CANCELLED',
          version: { increment: 1 },
        }) as unknown,
      },
    ]);
    expect(logged).toEqual([
      `order_cancelled order=${ORDER} actor=${OWNER} [req-1]`,
    ]);
  });

  it('only writes the order row (no inventory, movement, payment or delete operations exist on the client)', async () => {
    await service.cancel(ORDER, { reason: 'Duplicate order' }, OWNER);
    expect(updates).toHaveLength(1);
    expect(sql.join(' ')).not.toMatch(
      /DELETE|INSERT|ingredients|inventory_movements|payments/i,
    );
  });

  it('replay: same owner and same normalised reason -> 200 replayed, nothing written or logged', async () => {
    await service.cancel(ORDER, { reason: 'Customer left' }, OWNER);
    const snapshot = { ...row };
    logged.length = 0;
    updates.length = 0;
    const result = await service.cancel(
      ORDER,
      { reason: '  Customer   left ' },
      OWNER,
      'req-2',
    );
    expect(result.replayed).toBe(true);
    expect(row).toEqual(snapshot);
    expect(updates).toHaveLength(0);
    expect(logged).toEqual([]);
  });

  it('same owner with a different reason -> 409 and the original reason is kept', async () => {
    await service.cancel(ORDER, { reason: 'Customer left' }, OWNER);
    const snapshot = { ...row };
    await expect(
      service.cancel(ORDER, { reason: 'Wrong table' }, OWNER),
    ).rejects.toThrow(new ConflictException(alreadyCancelledMessage(41)));
    expect(row).toEqual(snapshot);
  });

  it('another owner on a cancelled order -> 409, record unchanged, rejection logged without the reason', async () => {
    await service.cancel(ORDER, { reason: 'Customer left' }, OWNER);
    const snapshot = { ...row };
    logged.length = 0;
    await expect(
      service.cancel(ORDER, { reason: 'Customer left' }, OWNER_2, 'r'),
    ).rejects.toThrow(ConflictException);
    expect(row).toEqual(snapshot);
    expect(logged).toEqual([
      `order_cancel_rejected reason=already_cancelled order=${ORDER} actor=${OWNER_2} [r]`,
    ]);
    expect(logged.join(' ')).not.toContain('Customer left');
  });

  it.each(['PREPARING', 'READY', 'SERVED'] as const)(
    '%s -> 409 not pending, nothing written',
    async (status) => {
      const accepted = new Date('2026-12-25T10:00:00Z');
      row = pending({
        status,
        acceptedAt: accepted,
        inventoryDeductedAt: accepted,
        version: 1,
      });
      const snapshot = { ...row };
      await expect(
        service.cancel(ORDER, { reason: 'Too late' }, OWNER),
      ).rejects.toThrow(new ConflictException(notPendingMessage(41)));
      expect(updates).toHaveLength(0);
      expect(row).toEqual(snapshot);
    },
  );

  it('kitchen acceptance committed between lock read and update (count 0) -> 409, no change', async () => {
    beforeUpdate = () => {
      if (row !== undefined)
        Object.assign(row, { status: 'PREPARING', acceptedAt: new Date() });
    };
    await expect(
      service.cancel(ORDER, { reason: 'Customer left' }, OWNER),
    ).rejects.toThrow(new ConflictException(notPendingMessage(41)));
    expect(row?.cancelledAt).toBeNull();
    expect(logged.some((l) => l.startsWith('order_cancelled'))).toBe(false);
  });

  it('a defensive check refuses a PENDING row that is already paid or deducted', async () => {
    row = pending({ paymentStatus: 'PAID' });
    await expect(
      service.cancel(ORDER, { reason: 'Customer left' }, OWNER),
    ).rejects.toThrow(ConflictException);
    expect(row.status).toBe('PENDING');
  });

  it('404 for an unknown order; 400 before any database work for an invalid reason', async () => {
    row = undefined;
    await expect(
      service.cancel(ORDER, { reason: 'Customer left' }, OWNER),
    ).rejects.toThrow(NotFoundException);
    sql.length = 0;
    row = pending();
    await expect(
      service.cancel(ORDER, { reason: 'x\u0000y' }, OWNER),
    ).rejects.toThrow(BadRequestException);
    expect(sql).toHaveLength(0);
  });

  it('lock timeout / serialization errors -> 503 busy, nothing changed or logged as cancelled', async () => {
    failNext = Object.assign(new Error('lock'), {
      meta: { driverAdapterError: { cause: { originalCode: '55P03' } } },
    });
    await expect(
      service.cancel(ORDER, { reason: 'Customer left' }, OWNER),
    ).rejects.toThrow(new ServiceUnavailableException(BUSY_MESSAGE));
    expect(row?.status).toBe('PENDING');
    expect(logged).toEqual([]);
  });

  it('concurrent identical cancellations by one owner: one transition, one audit event, one replay', async () => {
    const results = await Promise.all([
      service.cancel(ORDER, { reason: 'Customer left' }, OWNER),
      service.cancel(ORDER, { reason: 'Customer left' }, OWNER),
    ]);
    expect(results.map((r) => r.replayed).sort()).toEqual([false, true]);
    expect(row?.version).toBe(1);
    expect(logged.filter((l) => l.startsWith('order_cancelled'))).toHaveLength(
      1,
    );
  });
});
