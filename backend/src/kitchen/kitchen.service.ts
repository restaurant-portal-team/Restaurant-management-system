import { ConflictException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { fromThousandths } from '../ingredients/quantity.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isTransientDbError } from '../tables/tables.service.js';
import {
  decimalToThousandths,
  KITCHEN_ORDER_SELECT,
  KITCHEN_QUEUE_LIMIT,
  type KitchenOrderRow,
  type KitchenOrderView,
  quantityText,
  type StartPreparingResult,
  toKitchenOrderView,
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

const TX_OPTIONS = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 } as const;

type Tx = Prisma.TransactionClient;
type IngredientUnit = 'G' | 'ML' | 'PCS';

interface LockedOrder {
  id: string;
  order_number: number;
  status: KitchenOrderView['status'];
  accepted_by_id: string | null;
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
 * Logs carry ids, counts and the request id only - never notes or tokens.
 */
@Injectable()
export class KitchenService {
  private readonly logger = new Logger('Kitchen');

  constructor(private readonly prisma: PrismaService) {}

  async queue(): Promise<{ orders: KitchenOrderView[] }> {
    const rows = await this.prisma.order.findMany({
      where: { status: 'PENDING' },
      orderBy: [{ createdAt: 'asc' }, { orderNumber: 'asc' }],
      take: KITCHEN_QUEUE_LIMIT,
      select: KITCHEN_ORDER_SELECT,
    });
    return { orders: (rows as KitchenOrderRow[]).map(toKitchenOrderView) };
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
    return { order: toKitchenOrderView(row), replayed };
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
