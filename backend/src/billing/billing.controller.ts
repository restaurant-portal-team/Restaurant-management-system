import {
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
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { CurrentStaff, Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { BillingService } from './billing.service.js';
import type { BillingPage, BillView, RecordPaymentResult } from './billing.types.js';
import { ListBillingQuery, RecordPaymentDto } from './dto/billing.dto.js';

export const PAYMENT_THROTTLE = { limit: 30, ttl: 60_000 } as const;
const uuid = new ParseUUIDPipe({ version: undefined });

/** F16 billing. OWNER only on the server (D1): KITCHEN_STAFF and WAITER get 403, guests 401. */
@Controller()
@Roles('OWNER')
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  @Get('billing/orders')
  @Header('Cache-Control', 'no-store')
  list(@Query() query: ListBillingQuery): Promise<BillingPage> {
    return this.billing.list(query);
  }

  @Get('orders/:id/bill')
  @Header('Cache-Control', 'no-store')
  bill(@Param('id', uuid) id: string): Promise<BillView> {
    return this.billing.bill(id);
  }

  /** One cash payment per order. 200 (not 201) because an identical retry returns the first payment. */
  @Post('orders/:id/payments')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: PAYMENT_THROTTLE })
  @Header('Cache-Control', 'no-store')
  recordPayment(
    @Param('id', uuid) id: string,
    @Body() body: RecordPaymentDto,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<RecordPaymentResult> {
    return this.billing.recordPayment(id, body, actor.id, getRequestId(req));
  }
}
