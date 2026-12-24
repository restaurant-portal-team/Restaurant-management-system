import { Body, Controller, Get, Header, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { CurrentStaff, Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { MarkAlertsReadDto } from './dto/stock-alerts.dto.js';
import { StockAlertsService } from './stock-alerts.service.js';
import type { MarkReadResult, StockAlertCounts, StockAlertList } from './stock-alerts.types.js';

export const READ_THROTTLE = { limit: 60, ttl: 60_000 } as const;

/** F17 low-stock alerts. OWNER only on the server: KITCHEN_STAFF and WAITER get 403, guests 401. */
@Controller('inventory/low-stock')
@Roles('OWNER')
export class StockAlertsController {
  constructor(private readonly alerts: StockAlertsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(): Promise<StockAlertList> {
    return this.alerts.list();
  }

  @Get('count')
  @Header('Cache-Control', 'no-store')
  count(): Promise<StockAlertCounts> {
    return this.alerts.counts();
  }

  @Post('read')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: READ_THROTTLE })
  @Header('Cache-Control', 'no-store')
  read(
    @Body() body: MarkAlertsReadDto,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<MarkReadResult> {
    return this.alerts.markRead(body.alerts, actor.id, getRequestId(req));
  }
}
