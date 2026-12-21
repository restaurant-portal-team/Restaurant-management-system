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
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { CurrentStaff, Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import type { KitchenOrderView, StartPreparingResult } from './kitchen.types.js';
import { KitchenService } from './kitchen.service.js';

/**
 * F12 kitchen. Decision D2: KITCHEN_STAFF only on the server (RolesGuard) for both routes - OWNER and WAITER get
 * 403, guests 401. POST also passes the global Origin (CSRF) guard. Separate from the public F11 OrdersController,
 * which stays guest-only.
 */
export const NO_BODY_MESSAGE = 'This action does not accept any request body fields.';

@Controller()
@Roles('KITCHEN_STAFF')
export class KitchenController {
  constructor(private readonly kitchen: KitchenService) {}

  /** PENDING orders, oldest first (D7 kitchen view; polled every 10 s by the kitchen page, D8). */
  @Get('kitchen/orders')
  @Header('Cache-Control', 'no-store')
  queue(): Promise<{ orders: KitchenOrderView[] }> {
    return this.kitchen.queue();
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
    // Mass-assignment guard: the client may not supply quantities, prices, actor ids or statuses.
    if (body !== undefined && body !== null && (typeof body !== 'object' || Object.keys(body).length > 0)) {
      throw new BadRequestException(NO_BODY_MESSAGE);
    }
    return this.kitchen.startPreparing(id, actor.id, getRequestId(req));
  }
}
