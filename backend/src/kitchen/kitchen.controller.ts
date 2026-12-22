import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { CurrentStaff, Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { KitchenOrdersQuery } from './dto/kitchen-query.dto.js';
import type { KitchenOrderView, MarkReadyResult, StartPreparingResult } from './kitchen.types.js';
import { KitchenService } from './kitchen.service.js';

/**
 * F12/F13 kitchen. Decision D2: KITCHEN_STAFF only on the server (RolesGuard) for every route - OWNER and WAITER get
 * 403, guests 401. POST also passes the global Origin (CSRF) guard. Separate from the public F11 OrdersController,
 * which stays guest-only.
 */
export const NO_BODY_MESSAGE = 'This action does not accept any request body fields.';

// Mass-assignment guard: the client may not supply quantities, prices, actor ids, times or statuses.
function assertNoBody(body: unknown): void {
  if (body !== undefined && body !== null && (typeof body !== 'object' || Object.keys(body).length > 0)) {
    throw new BadRequestException(NO_BODY_MESSAGE);
  }
}

@Controller()
@Roles('KITCHEN_STAFF')
export class KitchenController {
  constructor(private readonly kitchen: KitchenService) {}

  /** One active kitchen list, oldest first: PENDING (default, F12), PREPARING or READY (F13). Polled every 10 s. */
  @Get('kitchen/orders')
  @Header('Cache-Control', 'no-store')
  queue(@Query() query: KitchenOrdersQuery): Promise<{ orders: KitchenOrderView[] }> {
    return this.kitchen.queue(query.status);
  }

  /** PENDING -> PREPARING with atomic, exactly-once stock deduction (D1, D4). 200 also for the same cook's retry. */
  @Post('orders/:id/start-preparing')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  startPreparing(
    @Param('id', new ParseUUIDPipe({ version: undefined })) id: string,
    @Body() body: unknown,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<StartPreparingResult> {
    assertNoBody(body);
    return this.kitchen.startPreparing(id, actor.id, getRequestId(req));
  }

  /** F13: PREPARING -> READY by any cook (D3); no stock change. 200 also for the same cook's retry (D4). */
  @Post('orders/:id/mark-ready')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  markReady(
    @Param('id', new ParseUUIDPipe({ version: undefined })) id: string,
    @Body() body: unknown,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<MarkReadyResult> {
    assertNoBody(body);
    return this.kitchen.markReady(id, actor.id, getRequestId(req));
  }
}
