import { Controller, Get, Header, Query, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { DashboardService } from './dashboard.service.js';
import type { OwnerDashboard } from './dashboard.types.js';
import { OwnerDashboardQuery } from './dto/dashboard-query.dto.js';

/** The page polls every 30 s; this leaves room for period changes and retries. */
export const DASHBOARD_THROTTLE = { limit: 30, ttl: 60_000 } as const;

/** F18 Owner dashboard. OWNER only on the server: KITCHEN_STAFF and WAITER get 403, guests 401. Read-only. */
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  @Get('owner')
  @Roles('OWNER')
  @Throttle({ default: DASHBOARD_THROTTLE })
  @Header('Cache-Control', 'no-store')
  owner(@Query() query: OwnerDashboardQuery, @Req() req: Request): Promise<OwnerDashboard> {
    return this.dashboard.owner(query, getRequestId(req));
  }
}
