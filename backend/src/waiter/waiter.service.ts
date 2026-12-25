import { ConflictException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { ImageUploadsService } from '../images/image-uploads.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isTransientDbError } from '../tables/tables.service.js';
import {
  type MarkServedResult,
  type ReadyOrdersResult,
  toWaiterOrderView,
  WAITER_ORDER_SELECT,
  WAITER_READY_LIMIT,
  type WaiterOrderRow,
} from './waiter.types.js';
import type { ImageUrlOf } from '../kitchen/kitchen.types.js';

export const ORDER_NOT_FOUND_MESSAGE = 'Order not found.';
export const BUSY_MESSAGE = 'The system is busy right now. The order was not changed. Please try again.';
export const notReadyMessage = (n: number): string => `Order #${String(n)} is not ready to serve yet.`;
export const cancelledMessage = (n: number): string => `Order #${String(n)} was cancelled and cannot be served.`;
export const alreadyServedMessage = (n: number): string => `Order #${String(n)} was already served by another waiter.`;

const TX_OPTIONS = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 } as const;

type Tx = Prisma.TransactionClient;

interface LockedOrder {
  order_number: number;
  status: WaiterOrderRow['status'];
  served_by_id: string | null;
}

/**
 * F14 waiter ready-to-serve (human-approved 2026-12-22, decisions D1-D8 with corrections).
 *
 * markServed runs ONE READ COMMITTED transaction (lock_timeout 3s) with the F12/F13 protocol: lock the order row
 * FOR UPDATE, decide from the locked status, then a conditional update (still READY, never served). Concurrent calls
 * queue on the row lock, so one READY -> SERVED transition can win. It writes the order row only: ingredients,
 * movements, requirements, items and payment state are never touched.
 *
 * Replay: while the order is SERVED, a retry by the waiter recorded in served_by_id returns replayed: true and writes
 * and logs nothing. This covers the SERVED state only; it is not a general idempotency guarantee for later states.
 */
@Injectable()
export class WaiterService {
  private readonly logger = new Logger('Waiter');

  private readonly imageUrl: ImageUrlOf;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() images?: ImageUploadsService,
  ) {
    this.imageUrl = (key) => images?.publicUrl(key) ?? null;
  }

  /** READY orders, longest waiting first. One extra row is read to report truncation. */
  async readyOrders(): Promise<ReadyOrdersResult> {
    const rows: WaiterOrderRow[] = await this.prisma.order.findMany({
      where: { status: 'READY' },
      orderBy: [{ readyAt: 'asc' }, { orderNumber: 'asc' }],
      take: WAITER_READY_LIMIT + 1,
      select: WAITER_ORDER_SELECT,
    });
    return {
      orders: rows.slice(0, WAITER_READY_LIMIT).map((row) => toWaiterOrderView(row, this.imageUrl)),
      hasMore: rows.length > WAITER_READY_LIMIT,
    };
  }

  async markServed(orderId: string, actorId: string, requestId?: string): Promise<MarkServedResult> {
    const id = orderId.toLowerCase();
    const context = `order=${id} actor=${actorId} [${requestId ?? '-'}]`;
    let result: MarkServedResult;
    try {
      result = await this.prisma.$transaction(
        async (tx) => this.serveInTransaction(tx, id, actorId, context),
        TX_OPTIONS,
      );
    } catch (error: unknown) {
      if (isTransientDbError(error)) throw new ServiceUnavailableException(BUSY_MESSAGE);
      throw error;
    }
    // Logged after commit, so the audit event exists only for a transition that really happened.
    if (!result.replayed) this.logger.log(`waiter_order_served ${context}`);
    return result;
  }

  private async serveInTransaction(tx: Tx, id: string, actorId: string, context: string): Promise<MarkServedResult> {
    await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
    const order = (
      await tx.$queryRaw<LockedOrder[]>`
        SELECT order_number, status::text AS status, served_by_id
          FROM orders WHERE id = ${id}::uuid FOR UPDATE`
    )[0];
    if (order === undefined) throw new NotFoundException(ORDER_NOT_FOUND_MESSAGE);

    const replayed = order.status === 'SERVED' && order.served_by_id === actorId;
    if (!replayed) {
      if (order.status !== 'READY') throw this.rejection(order, context);
      const updated = await tx.order.updateMany({
        where: { id, status: 'READY', servedById: null },
        data: { status: 'SERVED', servedById: actorId, servedAt: new Date(), version: { increment: 1 } },
      });
      if (updated.count !== 1) throw this.rejection({ ...order, status: 'SERVED' }, context);
    }
    const row = await tx.order.findUniqueOrThrow({ where: { id }, select: WAITER_ORDER_SELECT });
    return { order: toWaiterOrderView(row, this.imageUrl), replayed };
  }

  private rejection(order: LockedOrder, context: string): ConflictException {
    const [reason, message] =
      order.status === 'SERVED'
        ? ['already_served', alreadyServedMessage(order.order_number)]
        : order.status === 'CANCELLED'
          ? ['cancelled', cancelledMessage(order.order_number)]
          : ['not_ready', notReadyMessage(order.order_number)];
    this.logger.warn(`waiter_serve_rejected reason=${reason} ${context}`);
    return new ConflictException(message);
  }
}
