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
import { WaiterService } from './waiter.service.js';
import type { MarkServedResult, ReadyOrdersResult } from './waiter.types.js';

export const NO_BODY_MESSAGE = 'This action does not accept any request body fields.';

/** F14 waiter. WAITER only on the server (RolesGuard): OWNER and KITCHEN_STAFF get 403, guests 401. */
@Controller()
@Roles('WAITER')
export class WaiterController {
  constructor(private readonly waiter: WaiterService) {}

  /** READY orders, longest waiting first, at most 100 plus a hasMore flag. Polled every 10 s by the waiter page. */
  @Get('waiter/ready-orders')
  @Header('Cache-Control', 'no-store')
  readyOrders(): Promise<ReadyOrdersResult> {
    return this.waiter.readyOrders();
  }

  /** READY -> SERVED by any waiter. 200 also for the same waiter's retry while the order is SERVED. */
  @Post('orders/:id/mark-served')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  markServed(
    @Param('id', new ParseUUIDPipe({ version: undefined })) id: string,
    @Body() body: unknown,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<MarkServedResult> {
    // The client may not supply the actor, time, payment state or target status.
    if (body !== undefined && body !== null && (typeof body !== 'object' || Object.keys(body).length > 0)) {
      throw new BadRequestException(NO_BODY_MESSAGE);
    }
    return this.waiter.markServed(id, actor.id, getRequestId(req));
  }
}
