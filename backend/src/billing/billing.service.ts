import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InvalidNameError, normalizeName } from '../common/name-normalization.js';
import type { Prisma } from '../generated/prisma/client.js';
import { formatCents } from '../menu/money.js';
import { decimalToCents } from '../orders/orders.types.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isTransientDbError } from '../tables/tables.service.js';
import {
  BILL_SELECT,
  BILLING_MAX_PAGE_SIZE,
  BILLING_ORDER_SELECT,
  BILLING_PAGE_SIZE,
  type BillingPage,
  type BillView,
  DISCOUNT_REASON_MAX,
  itemsTotalCents,
  type RecordPaymentResult,
  toBillingOrderView,
  toBillView,
} from './billing.types.js';
import type { ListBillingQuery, RecordPaymentDto } from './dto/billing.dto.js';

export const ORDER_NOT_FOUND_MESSAGE = 'Order not found.';
export const BUSY_MESSAGE = 'The system is busy right now. No payment was recorded. Please try again.';
export const LIMIT_MESSAGE = `limit must be a whole number from 1 to ${String(BILLING_MAX_PAGE_SIZE)}`;
export const DISCOUNT_TOO_HIGH_MESSAGE = 'The discount cannot be more than the bill.';
export const REASON_REQUIRED_MESSAGE = 'Enter a reason for the discount.';
export const REASON_WITHOUT_DISCOUNT_MESSAGE = 'A discount reason is only allowed together with a discount.';
export const REASON_INVALID_MESSAGE = `The discount reason must be 1 to ${String(DISCOUNT_REASON_MAX)} characters of plain text.`;
export const alreadyPaidMessage = (n: number): string =>
  `Order #${String(n)} is already paid. No second payment was recorded.`;
export const notServedMessage = (n: number): string =>
  `Order #${String(n)} has not been served yet, so it cannot be paid.`;
export const cancelledMessage = (n: number): string => `Order #${String(n)} was cancelled and cannot be paid.`;
export const mismatchMessage = (n: number): string =>
  `The bill of order #${String(n)} does not add up. No payment was recorded.`;

const TX_OPTIONS = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 } as const;

type Tx = Prisma.TransactionClient;

interface LockedOrder {
  order_number: number;
  status: BillView['status'];
  payment_status: BillView['paymentStatus'];
}

interface PaymentRequest {
  discountCents: bigint;
  reason: string | null;
}

/**
 * F16 owner billing (human-approved 2026-12-24).
 *
 * recordPayment runs ONE READ COMMITTED transaction (lock_timeout 3s): lock the order row FOR UPDATE, decide from the
 * locked state, insert the payment and set the order PAID. Concurrent calls queue on the lock, and the unique
 * payments.order_id is the database backstop, so an order has at most one payment. The total is computed here from the
 * frozen item prices; the client sends only a discount and its reason. The order status, stock and items never change.
 *
 * Replay (D4): the same owner repeating exactly the recorded discount and reason gets the first payment back.
 */
@Injectable()
export class BillingService {
  private readonly logger = new Logger('Billing');

  constructor(private readonly prisma: PrismaService) {}

  /** SERVED orders by order number: unpaid oldest first, paid newest first. */
  async list(query: ListBillingQuery): Promise<BillingPage> {
    const limit = query.limit === undefined ? BILLING_PAGE_SIZE : Number(query.limit);
    if (limit < 1 || limit > BILLING_MAX_PAGE_SIZE) throw new BadRequestException(LIMIT_MESSAGE);
    const paymentStatus = query.payment ?? 'UNPAID';
    const direction = paymentStatus === 'UNPAID' ? 'asc' : 'desc';
    const after = query.cursor === undefined ? undefined : Number(query.cursor);
    const rows = await this.prisma.order.findMany({
      where: {
        status: 'SERVED',
        paymentStatus,
        ...(after === undefined ? {} : { orderNumber: direction === 'asc' ? { gt: after } : { lt: after } }),
      },
      orderBy: { orderNumber: direction },
      take: limit + 1,
      select: BILLING_ORDER_SELECT,
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      orders: page.map(toBillingOrderView),
      nextCursor: rows.length > limit && last !== undefined ? String(last.orderNumber) : null,
    };
  }

  async bill(id: string): Promise<BillView> {
    const row = await this.prisma.order.findUnique({ where: { id }, select: BILL_SELECT });
    if (row === null) throw new NotFoundException(ORDER_NOT_FOUND_MESSAGE);
    return toBillView(row);
  }

  async recordPayment(
    orderId: string,
    dto: RecordPaymentDto,
    actorId: string,
    requestId?: string,
  ): Promise<RecordPaymentResult> {
    const id = orderId.toLowerCase();
    const payment = parsePayment(dto);
    const context = `order=${id} actor=${actorId} [${requestId ?? '-'}]`;
    let result: RecordPaymentResult;
    try {
      result = await this.prisma.$transaction(
        async (tx) => this.payInTransaction(tx, id, payment, actorId, context),
        TX_OPTIONS,
      );
    } catch (error: unknown) {
      if (isTransientDbError(error)) throw new ServiceUnavailableException(BUSY_MESSAGE);
      throw error;
    }
    // Logged after commit, so the audit event exists only for a payment that really happened.
    if (!result.replayed) {
      const { discount = '0.00', total = '0.00' } = result.bill.payment ?? {};
      this.logger.log(`billing_payment_recorded total=${total} discount=${discount} ${context}`);
    }
    return result;
  }

  private async payInTransaction(
    tx: Tx,
    id: string,
    { discountCents, reason }: PaymentRequest,
    actorId: string,
    context: string,
  ): Promise<RecordPaymentResult> {
    await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
    const order = (
      await tx.$queryRaw<LockedOrder[]>`
        SELECT order_number, status::text AS status, payment_status::text AS payment_status
          FROM orders WHERE id = ${id}::uuid FOR UPDATE`
    )[0];
    if (order === undefined) throw new NotFoundException(ORDER_NOT_FOUND_MESSAGE);
    const number = order.order_number;

    const existing = await tx.payment.findUnique({
      where: { orderId: id },
      select: { recordedById: true, discountAmount: true, note: true },
    });
    if (existing !== null || order.payment_status === 'PAID') {
      const same =
        existing?.recordedById === actorId &&
        decimalToCents(existing.discountAmount) === discountCents &&
        existing.note === reason;
      if (!same) throw this.rejection('already_paid', alreadyPaidMessage(number), context);
      return { bill: await this.readBill(tx, id), replayed: true };
    }
    if (order.status === 'CANCELLED') throw this.rejection('cancelled', cancelledMessage(number), context);
    if (order.status !== 'SERVED') throw this.rejection('not_served', notServedMessage(number), context);

    const { subtotal, items } = await tx.order.findUniqueOrThrow({
      where: { id },
      select: { subtotal: true, items: { select: { unitPriceSnapshot: true, quantity: true } } },
    });
    const subtotalCents = itemsTotalCents(items);
    if (subtotalCents !== decimalToCents(subtotal)) {
      throw this.rejection('subtotal_mismatch', mismatchMessage(number), context);
    }
    if (discountCents > subtotalCents) throw new BadRequestException(DISCOUNT_TOO_HIGH_MESSAGE);

    const updated = await tx.order.updateMany({
      where: { id, status: 'SERVED', paymentStatus: 'UNPAID' },
      data: { paymentStatus: 'PAID', version: { increment: 1 } },
    });
    if (updated.count !== 1) throw this.rejection('already_paid', alreadyPaidMessage(number), context);
    await tx.payment.create({
      data: {
        orderId: id,
        method: 'CASH',
        subtotal: formatCents(subtotalCents),
        discountAmount: formatCents(discountCents),
        totalAmount: formatCents(subtotalCents - discountCents),
        note: reason,
        recordedById: actorId,
        paidAt: new Date(),
      },
      select: { id: true },
    });
    return { bill: await this.readBill(tx, id), replayed: false };
  }

  private async readBill(tx: Tx, id: string): Promise<BillView> {
    return toBillView(await tx.order.findUniqueOrThrow({ where: { id }, select: BILL_SELECT }));
  }

  private rejection(reason: string, message: string, context: string): ConflictException {
    this.logger.warn(`billing_payment_rejected reason=${reason} ${context}`);
    return new ConflictException(message);
  }
}

/** D3: an optional rupee discount; a reason is required with a discount and refused without one. */
function parsePayment(dto: RecordPaymentDto): PaymentRequest {
  const discountCents = decimalToCents(dto.discount ?? '0');
  const reason = normalizeReason(dto.discountReason);
  if (discountCents > 0n && reason === null) throw new BadRequestException(REASON_REQUIRED_MESSAGE);
  if (discountCents === 0n && reason !== null) throw new BadRequestException(REASON_WITHOUT_DISCOUNT_MESSAGE);
  return { discountCents, reason };
}

function normalizeReason(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') return null;
  try {
    return normalizeName(raw.normalize('NFC'), DISCOUNT_REASON_MAX).name;
  } catch (error: unknown) {
    if (error instanceof InvalidNameError) throw new BadRequestException(REASON_INVALID_MESSAGE);
    throw error;
  }
}
