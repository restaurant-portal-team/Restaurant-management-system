import { BadRequestException, ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { createFakeBillingDb, type FakeBillingDb } from '../../test/support/fake-billing-db.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  alreadyPaidMessage,
  BillingService,
  BUSY_MESSAGE,
  DISCOUNT_TOO_HIGH_MESSAGE,
  mismatchMessage,
  notServedMessage,
  REASON_REQUIRED_MESSAGE,
  REASON_WITHOUT_DISCOUNT_MESSAGE,
} from './billing.service.js';

const OWNER = '0190a000-0000-7000-8000-000000000001';
const OWNER_2 = '0190a000-0000-7000-8000-000000000002';
const UNKNOWN = '0190a000-0000-7000-8000-0000000000ff';

let db: FakeBillingDb;
let service: BillingService;
const logged: string[] = [];
const row = (id: string) => db.state.orders.find((order) => order.id === id);

beforeEach(() => {
  logged.length = 0;
  const capture = (m: unknown) => {
    logged.push(String(m));
  };
  vi.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  db = createFakeBillingDb({ [OWNER]: 'Owner One', [OWNER_2]: 'Owner Two' });
  service = new BillingService(db as unknown as PrismaService);
});

describe('BillingService lists and bill', () => {
  it('lists SERVED orders only: unpaid oldest first, paid newest first', async () => {
    const a = db.add();
    const b = db.add();
    const c = db.add();
    for (const status of ['PENDING', 'PREPARING', 'READY', 'CANCELLED'] as const) db.add(status);
    const numbers = async (payment?: 'UNPAID' | 'PAID') =>
      (await service.list(payment === undefined ? {} : { payment })).orders.map((o) => o.orderNumber);
    expect(await numbers()).toEqual([a.orderNumber, b.orderNumber, c.orderNumber]);
    await service.recordPayment(a.id, {}, OWNER);
    await service.recordPayment(b.id, { discount: '1', discountReason: 'x' }, OWNER);
    expect(await numbers('UNPAID')).toEqual([c.orderNumber]);
    expect(await numbers('PAID')).toEqual([b.orderNumber, a.orderNumber]);
  });

  it('pages without gaps or duplicates and validates the limit', async () => {
    const expected = Array.from({ length: 5 }, () => db.add().orderNumber);
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<BillingService['list']>> = await service.list({
        limit: '2',
        ...(cursor === null ? {} : { cursor }),
      });
      seen.push(...page.orders.map((o) => o.orderNumber));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual(expected);
    for (const limit of ['0', '101']) await expect(service.list({ limit })).rejects.toThrow(BadRequestException);
  });

  it('a SERVED order is UNPAID and payable until it is paid; other states are not payable', async () => {
    const served = db.add();
    expect(await service.bill(served.id)).toMatchObject({
      status: 'SERVED',
      paymentStatus: 'UNPAID',
      payable: true,
      payment: null,
      subtotal: '2401.00',
      items: [{ name: 'Pizza', quantity: 2, unitPrice: '1200.50', lineTotal: '2401.00' }],
    });
    expect((await service.bill(db.add('READY').id)).payable).toBe(false);
    await expect(service.bill(UNKNOWN)).rejects.toThrow(NotFoundException);
  });
});

describe('BillingService.recordPayment', () => {
  it('records one cash payment with server totals; the order status does not change', async () => {
    const order = db.add('SERVED', [
      ['Pizza', '1200.50', 2],
      ['Tea', '0.10', 3],
    ]);
    const result = await service.recordPayment(order.id.toUpperCase(), {}, OWNER, 'req-1');
    expect(result.replayed).toBe(false);
    expect(result.bill).toMatchObject({ status: 'SERVED', paymentStatus: 'PAID', payable: false, subtotal: '2401.30' });
    expect(result.bill.payment).toMatchObject({
      method: 'CASH',
      discount: '0.00',
      discountReason: null,
      total: '2401.30',
      recordedBy: 'Owner One',
    });
    expect(row(order.id)).toMatchObject({ status: 'SERVED', paymentStatus: 'PAID', version: 4 });
    expect(logged).toEqual([
      `billing_payment_recorded total=2401.30 discount=0.00 order=${order.id} actor=${OWNER} [req-1]`,
    ]);
  });

  it.each([
    ['0', '2401.00'],
    ['0.01', '2400.99'],
    ['100.5', '2300.50'],
    ['2400.99', '0.01'],
    ['2401', '0.00'],
  ])('discount %s gives total %s exactly', async (discount, total) => {
    const reason = discount === '0' ? {} : { discountReason: '  Regular   guest ' };
    const { bill } = await service.recordPayment(db.add().id, { discount, ...reason }, OWNER);
    expect(bill.payment?.total).toBe(total);
    expect(bill.payment?.discountReason).toBe(discount === '0' ? null : 'Regular guest');
  });

  it('refuses a discount above the bill, without a reason, or a reason without a discount', async () => {
    const { id } = db.add();
    const pay = (dto: object) => service.recordPayment(id, dto, OWNER);
    await expect(pay({ discount: '2401.01', discountReason: 'x' })).rejects.toThrow(DISCOUNT_TOO_HIGH_MESSAGE);
    await expect(pay({ discount: '5' })).rejects.toThrow(REASON_REQUIRED_MESSAGE);
    await expect(pay({ discount: '5', discountReason: '   ' })).rejects.toThrow(REASON_REQUIRED_MESSAGE);
    await expect(pay({ discountReason: 'x' })).rejects.toThrow(REASON_WITHOUT_DISCOUNT_MESSAGE);
    await expect(pay({ discount: '5', discountReason: 'a\u0000b' })).rejects.toThrow(BadRequestException);
    await expect(pay({ discount: '5', discountReason: 'a'.repeat(301) })).rejects.toThrow(BadRequestException);
    expect(db.state.payments).toHaveLength(0);
    expect(row(id)).toMatchObject({ paymentStatus: 'UNPAID', version: 3 });
  });

  it('the same owner retrying the same payment gets it back; anything else is refused', async () => {
    const { id, orderNumber } = db.add();
    const dto = { discount: '1.00', discountReason: 'Late' };
    const first = await service.recordPayment(id, dto, OWNER);
    const retry = await service.recordPayment(id, { discount: '1', discountReason: ' Late ' }, OWNER);
    expect(retry).toEqual({ bill: first.bill, replayed: true });
    const message = alreadyPaidMessage(orderNumber);
    await expect(service.recordPayment(id, dto, OWNER_2)).rejects.toThrow(message);
    await expect(service.recordPayment(id, {}, OWNER)).rejects.toThrow(message);
    expect(db.state.payments).toHaveLength(1);
    expect(row(id)?.version).toBe(4);
    expect(logged.filter((l) => l.startsWith('billing_payment_recorded'))).toHaveLength(1);
    expect(logged.join('\n')).not.toContain('Late');
  });

  it('concurrent payments by two owners: exactly one is recorded', async () => {
    const { id } = db.add();
    const results = await Promise.allSettled(
      [OWNER, OWNER_2, OWNER_2, OWNER].map((actor) => service.recordPayment(id, {}, actor)),
    );
    const fresh = results.filter((r) => r.status === 'fulfilled' && !r.value.replayed);
    expect(fresh).toHaveLength(1);
    expect(results.every((r) => r.status === 'fulfilled' || r.reason instanceof ConflictException)).toBe(true);
    expect(db.state.payments).toHaveLength(1);
  });

  it.each(['PENDING', 'PREPARING', 'READY', 'CANCELLED'] as const)('%s orders cannot be paid', async (status) => {
    const { id, orderNumber } = db.add(status);
    const attempt = service.recordPayment(id, {}, OWNER);
    await expect(attempt).rejects.toThrow(status === 'CANCELLED' ? 'was cancelled' : notServedMessage(orderNumber));
    expect(row(id)).toMatchObject({ status, paymentStatus: 'UNPAID', version: 3 });
    expect(db.state.payments).toHaveLength(0);
  });

  it('refuses a bill whose items do not add up to the stored subtotal', async () => {
    const { id, orderNumber } = db.add('SERVED', [['Pizza', '1200.50', 2]], '1.00');
    await expect(service.recordPayment(id, {}, OWNER)).rejects.toThrow(mismatchMessage(orderNumber));
    expect(db.state.payments).toHaveLength(0);
    expect(logged.join()).toContain('reason=subtotal_mismatch');
  });

  it('is all or nothing: a failed payment insert leaves the order UNPAID', async () => {
    const { id } = db.add();
    db.hooks.failNextPayment = new Error('disk full');
    await expect(service.recordPayment(id, {}, OWNER)).rejects.toThrow('disk full');
    expect(row(id)).toMatchObject({ paymentStatus: 'UNPAID', version: 3 });
    expect((await service.recordPayment(id, {}, OWNER)).replayed).toBe(false);
  });

  it('unknown order 404; a lock timeout is a safe 503', async () => {
    await expect(service.recordPayment(UNKNOWN, {}, OWNER)).rejects.toThrow(NotFoundException);
    db.hooks.failNextTransaction = Object.assign(new Error('SELECT secret'), { code: 'P2028' });
    await expect(service.recordPayment(db.add().id, {}, OWNER)).rejects.toThrow(BUSY_MESSAGE);
  });
});
