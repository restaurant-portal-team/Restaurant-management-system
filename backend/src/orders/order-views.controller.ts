import { Body, Controller, Get, Header, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { CurrentStaff, Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { CancelOrderDto } from './dto/cancel-order.dto.js';
import { ListOrdersQuery } from './dto/order-views.dto.js';
import { type CancelOrderResult, OrderCancelService } from './order-cancel.service.js';
import { OrderViewsService } from './order-views.service.js';
import type { OrderPage, OwnerOrderDetail, OwnerOrderView, StaffOrderView } from './order-views.types.js';

export const CANCEL_THROTTLE = { limit: 30, ttl: 60_000 } as const;

/**
 * F15 staff order views and F21 owner cancellation. Kept apart from OrdersController, which is @Public for guests:
 * every route here needs a session and a role. The service narrows statuses, period and fields to the caller's role.
 */
@Controller('orders')
export class OrderViewsController {
  constructor(
    private readonly views: OrderViewsService,
    private readonly cancellation: OrderCancelService,
  ) {}

  @Get()
  @Roles('OWNER', 'KITCHEN_STAFF', 'WAITER')
  @Header('Cache-Control', 'no-store')
  list(
    @Query() query: ListOrdersQuery,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<OrderPage<OwnerOrderView | StaffOrderView>> {
    return this.views.list(query, actor, getRequestId(req));
  }

  @Get(':id')
  @Roles('OWNER')
  @Header('Cache-Control', 'no-store')
  detail(@Param('id', new ParseUUIDPipe({ version: undefined })) id: string): Promise<OwnerOrderDetail> {
    return this.views.detail(id);
  }

  /** F21: OWNER cancels a PENDING order with a reason. 200 (not 201): the same owner's identical retry is a replay. */
  @Post(':id/cancel')
  @Roles('OWNER')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: CANCEL_THROTTLE })
  @Header('Cache-Control', 'no-store')
  cancel(
    @Param('id', new ParseUUIDPipe({ version: undefined })) id: string,
    @Body() body: CancelOrderDto,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<CancelOrderResult> {
    return this.cancellation.cancel(id, body, actor.id, getRequestId(req));
  }
}
