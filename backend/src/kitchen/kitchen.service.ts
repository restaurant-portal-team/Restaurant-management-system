import { ConflictException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { fromThousandths } from '../ingredients/quantity.js';
import { ImageUploadsService } from '../images/image-uploads.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { syncStockAlerts } from '../stock-alerts/stock-alert-sync.js';
import { isTransientDbError } from '../tables/tables.service.js';
import {
  decimalToThousandths,
  KITCHEN_ORDER_SELECT,
  KITCHEN_QUEUE_LIMIT,
  type KitchenOrderRow,
  type KitchenOrderView,
  type KitchenQueueStatus,
  type MarkReadyResult,
  quantityText,
  type StartPreparingResult,
  toKitchenOrderView,
  type ImageUrlOf,
} from './kitchen.types.js';

export const ORDER_NOT_FOUND_MESSAGE = 'Order not found.';
export const BUSY_MESSAGE = 'The kitchen system is busy right now. Please try again.';
export const alreadyAcceptedMessage = (n: number): string =>
  `Order #${String(n)} was already accepted by another cook.`;
export const cancelledMessage = (n: number): string => `Order #${String(n)} was cancelled and cannot be prepared.`;
export const archivedMessage = (n: number): string =>
  `Order #${String(n)} uses an ingredient that is no longer in the stock list. Ask the owner to review the order.`;
export const insufficientMessage = (n: number, shortages: string[]): string =>
  `Not enough stock to start order #${String(n)}: ${shortages.join(', ')}. Ask the owner to restock.`;
export const notStartedMessage = (n: number): string =>
  `Order #${String(n)} has not been started yet. Accept it before marking it ready.`;
export const alreadyReadyMessage = (n: number): string => `Order #${String(n)} was already marked ready.`;

/** Oldest first by the moment the order entered the list. */
const QUEUE_ORDER = {
  PENDING: { createdAt: 'asc' },
  PREPARING: { acceptedAt: 'asc' },
  READY: { readyAt: 'asc' },
} as const satisfies Record<KitchenQueueStatus, Prisma.OrderOrderByWithRelationInput>;

const TX_OPTIONS = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 } as const;

type Tx = Prisma.TransactionClient;
type IngredientUnit = 'G' | 'ML' | 'PCS';

interface LockedOrder {
  id: string;
  order_number: number;
  status: KitchenOrderView['status'];
  accepted_by_id: string | null;
}

interface LockedReadyOrder {
  order_number: number;
  status: KitchenOrderView['status'];
  ready_by_id: string | null;
}

interface LockedIngredient {
  id: string;
  name: string;
  unit: IngredientUnit;
  stock: string;
  is_archived: boolean;
}

/** Ends the transaction without writes and carries the decided response out (nothing to roll back). */
class Outcome extends Error {
  constructor(readonly replayed: boolean) {
    super('kitchen outcome');
  }
}

/**
 * F12 kitchen queue and accept-to-prepare (human-approved 2026-12-21, decisions D1-D8).
 *
 * startPreparing runs ONE READ COMMITTED transaction (lock_timeout 3s); locks are always taken in this order:
 *   1. the order row FOR UPDATE - concurrent accepts of the same order queue here; the loser then sees PREPARING
 *      and gets 409 (or 200 replay if it is the same cook, D5), so stock is deducted exactly once (D4);
 *   2. the order's ingredient rows FOR UPDATE in id order - F08 adjustments and other accepts on the same
 *      ingredients wait; id order prevents deadlocks between two accepts that share ingredients.
 * Then every requirement (snapshotted at placement by F11) is checked against current stock; any shortage or
 * archived ingredient aborts with 409 and NO write (order stays PENDING, D3/D6). Otherwise stock is decremented,
 * stock_version incremented, one STOCK_OUT movement per ingredient is inserted (unique per order + ingredient +
 * type, DB backstop), and the order becomes PREPARING with acceptedBy/acceptedAt and the inventoryDeductedAt marker
 * via a conditional update (status still PENDING). Any error rolls everything back.
 *
 * markReady (F13, human-approved 2026-12-22, decisions D1-D8) locks only the order row and moves PREPARING -> READY
 * with readyBy/readyAt. It never reads or writes ingredients or movements. Any cook may do it (D3).
 * Logs carry ids, counts and the request id only - never notes or tokens.
 */
@Injectable()
export class KitchenService {
  private readonly logger = new Logger('Kitchen');

  private readonly imageUrl: ImageUrlOf;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() images?: ImageUploadsService,
  ) {
    this.imageUrl = (key) => images?.publicUrl(key) ?? null;
  }

  async queue(status: KitchenQueueStatus = 'PENDING'): Promise<{ orders: KitchenOrderView[] }> {
    const rows = await this.prisma.order.findMany({
      where: { status },
      orderBy: [QUEUE_ORDER[status], { orderNumber: 'asc' }],
      take: KITCHEN_QUEUE_LIMIT,
      select: KITCHEN_ORDER_SELECT,
    });
    return { orders: (rows as KitchenOrderRow[]).map((row) => toKitchenOrderView(row, this.imageUrl)) };
  }

  async startPreparing(orderId: string, actorId: string, requestId?: string): Promise<StartPreparingResult> {
    const id = orderId.toLowerCase();
    let replayed = false;
    try {
      await this.prisma.$transaction(async (tx) => this.acceptInTransaction(tx, id, actorId, requestId), TX_OPTIONS);
    } catch (error: unknown) {
      if (error instanceof Outcome) replayed = error.replayed;
      else if (isTransientDbError(error)) throw new ServiceUnavailableException(BUSY_MESSAGE);
      else if (isUniqueViolation(error)) {
        this.logger.warn(`kitchen_accept_rejected reason=duplicate order=${id} actor=${actorId} [${requestId ?? '-'}]`);
        throw new ConflictException('This order was already accepted.');
      } else throw error;
    }
    const row = await this.prisma.order.findUniqueOrThrow({ where: { id }, select: KITCHEN_ORDER_SELECT });
    return { order: toKitchenOrderView(row, this.imageUrl), replayed };
  }

  /** F13: PREPARING -> READY. Stock was already deducted at acceptance and is not touched here. */
  async markReady(orderId: string, actorId: string, requestId?: string): Promise<MarkReadyResult> {
    const id = orderId.toLowerCase();
    let replayed = false;
    try {
      await this.prisma.$transaction(async (tx) => this.readyInTransaction(tx, id, actorId, requestId), TX_OPTIONS);
    } catch (error: unknown) {
      if (error instanceof Outcome) replayed = error.replayed;
      else if (isTransientDbError(error)) throw new ServiceUnavailableException(BUSY_MESSAGE);
      else throw error;
    }
    const row = await this.prisma.order.findUniqueOrThrow({ where: { id }, select: KITCHEN_ORDER_SELECT });
    return { order: toKitchenOrderView(row, this.imageUrl), replayed };
  }

  private async readyInTransaction(tx: Tx, id: string, actorId: string, requestId?: string): Promise<void> {
    await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
    const order = (
      await tx.$queryRaw<LockedReadyOrder[]>`
        SELECT order_number, status::text AS status, ready_by_id
          FROM orders WHERE id = ${id}::uuid FOR UPDATE`
    )[0];
    if (order === undefined) throw new NotFoundException(ORDER_NOT_FOUND_MESSAGE);
    const number = order.order_number;

    if (order.status !== 'PREPARING') {
      if (order.status !== 'CANCELLED' && order.ready_by_id === actorId) throw new Outcome(true);
      const [reason, message] =
        order.status === 'PENDING'
          ? ['not_started', notStartedMessage(number)]
          : order.status === 'CANCELLED'
            ? ['cancelled', cancelledMessage(number)]
            : ['already_ready', alreadyReadyMessage(number)];
      this.logger.warn(
        `kitchen_ready_rejected reason=${reason} order=${id} number=${String(number)} actor=${actorId} [${requestId ?? '-'}]`,
      );
      throw new ConflictException(message);
    }

    const updated = await tx.order.updateMany({
      where: { id, status: 'PREPARING' },
      data: { status: 'READY', readyById: actorId, readyAt: new Date(), version: { increment: 1 } },
    });
    if (updated.count !== 1) throw new ConflictException(alreadyReadyMessage(number));
    this.logger.log(`kitchen_order_ready order=${id} number=${String(number)} actor=${actorId} [${requestId ?? '-'}]`);
  }

  private async acceptInTransaction(tx: Tx, id: string, actorId: string, requestId?: string): Promise<void> {
    const reject = (reason: string, number: number) => {
      this.logger.warn(
        `kitchen_accept_rejected reason=${reason} order=${id} number=${String(number)} actor=${actorId} [${requestId ?? '-'}]`,
      );
    };
    await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
    const order = (
      await tx.$queryRaw<LockedOrder[]>`
        SELECT id, order_number, status::text AS status, accepted_by_id
          FROM orders WHERE id = ${id}::uuid FOR UPDATE`
    )[0];
    if (order === undefined) throw new NotFoundException(ORDER_NOT_FOUND_MESSAGE);

    if (order.status !== 'PENDING') {
      if (order.status !== 'CANCELLED' && order.accepted_by_id === actorId) throw new Outcome(true);
      reject(order.status === 'CANCELLED' ? 'cancelled' : 'not_pending', order.order_number);
      throw new ConflictException(
        order.status === 'CANCELLED'
          ? cancelledMessage(order.order_number)
          : alreadyAcceptedMessage(order.order_number),
      );
    }

    const requirements = await tx.orderIngredientRequirement.findMany({
      where: { orderId: id },
      select: { ingredientId: true, requiredQuantity: true },
    });
    const ids = requirements.map((r) => r.ingredientId).sort();
    const ingredients =
      ids.length === 0
        ? []
        : await tx.$queryRaw<LockedIngredient[]>`
            SELECT id, name, unit::text AS unit, stock_quantity::text AS stock, is_archived
              FROM ingredients WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
    const byId = new Map(ingredients.map((row) => [row.id, row]));

    const plan: { ingredient: LockedIngredient; required: bigint; next: bigint }[] = [];
    const shortages: string[] = [];
    for (const requirement of requirements) {
      const ingredient = byId.get(requirement.ingredientId);
      if (ingredient === undefined || ingredient.is_archived) {
        reject('archived_ingredient', order.order_number);
        throw new ConflictException(archivedMessage(order.order_number));
      }
      const required = decimalToThousandths(requirement.requiredQuantity);
      const stock = decimalToThousandths(ingredient.stock);
      if (required > stock) {
        shortages.push(
          `${ingredient.name} (need ${quantityText(required, ingredient.unit)}, have ${quantityText(stock, ingredient.unit)})`,
        );
      } else plan.push({ ingredient, required, next: stock - required });
    }
    if (shortages.length > 0) {
      reject('insufficient_stock', order.order_number);
      throw new ConflictException(insufficientMessage(order.order_number, shortages));
    }

    for (const step of plan.sort((a, b) => (a.ingredient.id < b.ingredient.id ? -1 : 1))) {
      await tx.ingredient.update({
        where: { id: step.ingredient.id },
        data: { stockQuantity: fromThousandths(step.next), stockVersion: { increment: 1 } },
        select: { id: true },
      });
      await tx.inventoryMovement.create({
        data: {
          ingredientId: step.ingredient.id,
          orderId: id,
          type: 'STOCK_OUT',
          quantityDelta: `-${fromThousandths(step.required)}`,
          balanceAfter: fromThousandths(step.next),
          actorId,
        },
        select: { id: true },
      });
    }
    // F17: low-stock alerts follow the ingredients (same lock order) and commit or roll back with the deduction.
    await syncStockAlerts(
      tx,
      plan.map((step) => step.ingredient.id),
      'STOCK',
    );

    const now = new Date();
    const updated = await tx.order.updateMany({
      where: { id, status: 'PENDING' },
      data: {
        status: 'PREPARING',
        acceptedById: actorId,
        acceptedAt: now,
        inventoryDeductedAt: now,
        version: { increment: 1 },
      },
    });
    if (updated.count !== 1) throw new ConflictException(alreadyAcceptedMessage(order.order_number));
    this.logger.log(
      `kitchen_order_accepted order=${id} number=${String(order.order_number)} actor=${actorId} ingredients=${String(plan.length)} [${requestId ?? '-'}]`,
    );
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
}
