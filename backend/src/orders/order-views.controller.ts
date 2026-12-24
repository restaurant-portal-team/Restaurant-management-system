import { Controller, Get, Header, Param, ParseUUIDPipe, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { CurrentStaff, Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { ListOrdersQuery } from './dto/order-views.dto.js';
import { OrderViewsService } from './order-views.service.js';
import type { OrderPage, OwnerOrderDetail, OwnerOrderView, StaffOrderView } from './order-views.types.js';

/**
 * F15 staff order views. Kept apart from OrdersController, which is @Public for guests: every route here needs a
 * session and a role. The service narrows statuses, period and fields to the caller's role.
 */
@Controller('orders')
export class OrderViewsController {
  constructor(private readonly views: OrderViewsService) {}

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
}
