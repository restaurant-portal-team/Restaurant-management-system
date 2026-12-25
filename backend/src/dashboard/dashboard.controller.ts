import { Controller, Get, Header, Query, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { DashboardService } from './dashboard.service.js';
import type { KitchenDashboard, OwnerDashboard } from './dashboard.types.js';
import { OwnerDashboardQuery } from './dto/dashboard-query.dto.js';
import { assertNoQuery, KitchenDashboardService } from './kitchen-dashboard.service.js';

/** The page polls every 30 s; this leaves room for period changes and retries. */
export const DASHBOARD_THROTTLE = { limit: 30, ttl: 60_000 } as const;

/**
 * F18 Owner dashboard (OWNER only) and F19 Kitchen dashboard (KITCHEN_STAFF only). Other roles get 403, guests 401.
 * Both read-only and not cached.
 */
@Controller('dashboard')
export class DashboardController {
  constructor(
    private readonly dashboard: DashboardService,
    private readonly kitchenDashboard: KitchenDashboardService,
  ) {}

  @Get('owner')
  @Roles('OWNER')
  @Throttle({ default: DASHBOARD_THROTTLE })
  @Header('Cache-Control', 'no-store')
  owner(@Query() query: OwnerDashboardQuery, @Req() req: Request): Promise<OwnerDashboard> {
    return this.dashboard.owner(query, getRequestId(req));
  }

  /** F19: takes no query parameters; any parameter (also repeated) is rejected with 400. */
  @Get('kitchen')
  @Roles('KITCHEN_STAFF')
  @Throttle({ default: DASHBOARD_THROTTLE })
  @Header('Cache-Control', 'no-store')
  kitchen(@Req() req: Request): Promise<KitchenDashboard> {
    assertNoQuery(req.query, req.originalUrl);
    return this.kitchenDashboard.kitchen(getRequestId(req));
  }
}
