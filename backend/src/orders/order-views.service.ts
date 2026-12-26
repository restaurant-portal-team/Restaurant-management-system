import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { ListOrdersQuery } from './dto/order-views.dto.js';
import {
  type OrderPage,
  ORDERS_MAX_PAGE_SIZE,
  ORDERS_PAGE_SIZE,
  type OrderStatusName,
  type OrderViewName,
  OWNER_DETAIL_SELECT,
  OWNER_ORDER_SELECT,
  type OwnerOrderDetail,
  type OwnerOrderView,
  ROLE_VIEWS,
  STAFF_HISTORY_DAYS,
  STAFF_ORDER_SELECT,
  type StaffOrderView,
  toOwnerOrderDetail,
  toOwnerOrderView,
  toStaffOrderView,
} from './order-views.types.js';

export const ORDER_NOT_FOUND_MESSAGE = 'Order not found.';
export const VIEW_FORBIDDEN_MESSAGE = 'You do not have access to these orders.';
export const LIMIT_MESSAGE = `limit must be a whole number from 1 to ${String(ORDERS_MAX_PAGE_SIZE)}`;

const DAY_MS = 86_400_000;

/**
 * F15 read-only order views over the single orders table (one source of truth). The role comes from the session, never
 * from the request, and decides which statuses, period and fields are read. Nothing is written here.
 */
@Injectable()
export class OrderViewsService {
  private readonly logger = new Logger('OrderViews');

  constructor(private readonly prisma: PrismaService) {}

  /** Pages by order number (unique, so no duplicates or gaps): active lists oldest first, the others newest first. */
  async list(
    query: ListOrdersQuery,
    actor: AuthenticatedStaff,
    requestId?: string,
  ): Promise<OrderPage<OwnerOrderView | StaffOrderView>> {
    const limit = query.limit === undefined ? ORDERS_PAGE_SIZE : Number(query.limit);
    if (limit < 1 || limit > ORDERS_MAX_PAGE_SIZE) throw new BadRequestException(LIMIT_MESSAGE);

    const { view, statuses } = this.scope(query, actor, requestId);
    const direction = view === 'active' ? 'asc' : 'desc';
    const and: Prisma.OrderWhereInput[] = [{ status: { in: [...statuses] } }];
    if (view === 'history') {
      const since = new Date(Date.now() - STAFF_HISTORY_DAYS * DAY_MS);
      and.push({ OR: [{ servedAt: { gte: since } }, { cancelledAt: { gte: since } }] });
    }
    if (query.orderNumber !== undefined) and.push({ orderNumber: Number(query.orderNumber) });
    if (query.cursor !== undefined) {
      const after = Number(query.cursor);
      and.push({ orderNumber: direction === 'asc' ? { gt: after } : { lt: after } });
    }
    const page = { where: { AND: and }, orderBy: { orderNumber: direction }, take: limit + 1 } as const;

    if (actor.role === 'OWNER') {
      return paged(await this.prisma.order.findMany({ ...page, select: OWNER_ORDER_SELECT }), limit, toOwnerOrderView);
    }
    const waiterId = actor.role === 'WAITER' ? actor.id : null;
    return paged(await this.prisma.order.findMany({ ...page, select: STAFF_ORDER_SELECT }), limit, (row) =>
      toStaffOrderView(row, waiterId),
    );
  }

  /** D3: the controller allows the owner only. */
  async detail(id: string): Promise<OwnerOrderDetail> {
    const row = await this.prisma.order.findUnique({ where: { id }, select: OWNER_DETAIL_SELECT });
    if (row === null) throw new NotFoundException(ORDER_NOT_FOUND_MESSAGE);
    return toOwnerOrderDetail(row);
  }

  private scope(
    query: ListOrdersQuery,
    actor: AuthenticatedStaff,
    requestId?: string,
  ): { view: OrderViewName; statuses: readonly OrderStatusName[] } {
    const views = ROLE_VIEWS[actor.role];
    const view = query.view ?? (Object.keys(views)[0] as OrderViewName);
    const allowed = views[view];
    const refused =
      allowed === undefined ||
      (query.status !== undefined && !allowed.includes(query.status)) ||
      (query.orderNumber !== undefined && actor.role !== 'OWNER');
    if (refused) {
      this.logger.warn(`order_view_refused role=${actor.role} actor=${actor.id} view=${view} [${requestId ?? '-'}]`);
      throw new ForbiddenException(VIEW_FORBIDDEN_MESSAGE);
    }
    return { view, statuses: query.status === undefined ? allowed : [query.status] };
  }
}

function paged<Row extends { orderNumber: number }, T>(
  rows: Row[],
  limit: number,
  toView: (row: Row) => T,
): OrderPage<T> {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    orders: page.map(toView),
    nextCursor: rows.length > limit && last !== undefined ? String(last.orderNumber) : null,
  };
}
