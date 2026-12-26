import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  InvalidNameError,
  normalizeName,
} from '../common/name-normalization.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isTransientDbError } from '../tables/tables.service.js';
import type { CancelOrderDto } from './dto/cancel-order.dto.js';
import { OrderViewsService } from './order-views.service.js';
import type { OwnerOrderDetail } from './order-views.types.js';

export const CANCEL_REASON_MIN = 3;
export const CANCEL_REASON_MAX = 300;
export const ORDER_NOT_FOUND_MESSAGE = 'Order not found.';
export const REASON_MESSAGE = `reason must be ${String(CANCEL_REASON_MIN)}-${String(CANCEL_REASON_MAX)} characters without control characters`;
export const BUSY_MESSAGE =
  'The system is busy right now. The order was not changed. Please try again.';
export const notPendingMessage = (n: number): string =>
  `Order #${String(n)} has already been accepted by the kitchen and can no longer be cancelled.`;
export const alreadyCancelledMessage = (n: number): string =>
  `Order #${String(n)} was already cancelled.`;

const TX_OPTIONS = {
  isolationLevel: 'ReadCommitted',
  maxWait: 5_000,
  timeout: 10_000,
} as const;

type Tx = Prisma.TransactionClient;

interface LockedOrder {
  order_number: number;
  status: 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' | 'CANCELLED';
  cancelled_by_id: string | null;
  cancel_reason: string | null;
}

export interface CancelOrderResult {
  order: OwnerOrderDetail;
  replayed: boolean;
}

/** NFC, trim, collapse whitespace runs, no control characters, 3-300 code points (VARCHAR(300) semantics). */
export function normalizeCancelReason(raw: string): string {
  let reason: string;
  try {
    reason = normalizeName(raw.normalize('NFC'), CANCEL_REASON_MAX).name;
  } catch (error: unknown) {
    if (error instanceof InvalidNameError)
      throw new BadRequestException(REASON_MESSAGE);
    throw error;
  }
  if (Array.from(reason).length < CANCEL_REASON_MIN)
    throw new BadRequestException(REASON_MESSAGE);
  return reason;
}

/**
 * F21 (D3, human-approved 2026-12-25) owner cancellation of PENDING orders.
 *
 * ONE READ COMMITTED transaction (lock_timeout 3s) with the F12-F14 protocol: lock the order row FOR UPDATE, decide
 * from the locked state, then a conditional update (still PENDING, never accepted, no stock deducted, unpaid, not
 * cancelled). Kitchen acceptance locks the same row first, so exactly one of the two transitions can win: a cancelled
 * order is refused by the kitchen ("cancelled"), an accepted order is refused here (409). Only the order row is
 * written: items, ingredient requirement snapshots, ingredients, movements and payments are never touched, and nothing
 * is deleted.
 *
 * Replay: a retry by the owner recorded in cancelled_by_id with the same normalised reason returns replayed: true and
 * writes and logs nothing. A different reason or another owner gets 409 and the original record is kept.
 *
 * Logging: order id, actor id and request id only - never the reason or customer data.
 */
@Injectable()
export class OrderCancelService {
  private readonly logger = new Logger('OrderCancel');

  constructor(
    private readonly prisma: PrismaService,
    private readonly views: OrderViewsService,
  ) {}

  async cancel(
    orderId: string,
    dto: CancelOrderDto,
    actorId: string,
    requestId?: string,
  ): Promise<CancelOrderResult> {
    const reason = normalizeCancelReason(dto.reason);
    const id = orderId.toLowerCase();
    const context = `order=${id} actor=${actorId} [${requestId ?? '-'}]`;
    let replayed: boolean;
    try {
      replayed = await this.prisma.$transaction(
        async (tx) =>
          this.cancelInTransaction(tx, id, reason, actorId, context),
        TX_OPTIONS,
      );
    } catch (error: unknown) {
      if (isTransientDbError(error))
        throw new ServiceUnavailableException(BUSY_MESSAGE);
      throw error;
    }
    // Logged after commit, so the audit event exists only for a cancellation that really happened.
    if (!replayed) this.logger.log(`order_cancelled ${context}`);
    // CANCELLED is terminal, so reading the owner detail after the commit returns the committed cancellation.
    return { order: await this.views.detail(id), replayed };
  }

  private async cancelInTransaction(
    tx: Tx,
    id: string,
    reason: string,
    actorId: string,
    context: string,
  ): Promise<boolean> {
    await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
    const order = (
      await tx.$queryRaw<LockedOrder[]>`
        SELECT order_number, status::text AS status, cancelled_by_id::text AS cancelled_by_id, cancel_reason
          FROM orders WHERE id = ${id}::uuid FOR UPDATE`
    )[0];
    if (order === undefined)
      throw new NotFoundException(ORDER_NOT_FOUND_MESSAGE);

    if (order.status === 'CANCELLED') {
      if (order.cancelled_by_id === actorId && order.cancel_reason === reason)
        return true;
      throw this.rejection(
        'already_cancelled',
        alreadyCancelledMessage(order.order_number),
        context,
      );
    }
    if (order.status !== 'PENDING') {
      throw this.rejection(
        'not_pending',
        notPendingMessage(order.order_number),
        context,
      );
    }
    const updated = await tx.order.updateMany({
      where: {
        id,
        status: 'PENDING',
        acceptedAt: null,
        inventoryDeductedAt: null,
        paymentStatus: 'UNPAID',
        cancelledAt: null,
      },
      data: {
        status: 'CANCELLED',
        cancelledById: actorId,
        cancelledAt: new Date(),
        cancelReason: reason,
        version: { increment: 1 },
      },
    });
    if (updated.count !== 1)
      throw this.rejection(
        'not_pending',
        notPendingMessage(order.order_number),
        context,
      );
    return false;
  }

  private rejection(
    reason: string,
    message: string,
    context: string,
  ): ConflictException {
    this.logger.warn(`order_cancel_rejected reason=${reason} ${context}`);
    return new ConflictException(message);
  }
}
