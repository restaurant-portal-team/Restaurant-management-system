import { Controller, Get, Header, Query, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { CurrentStaff, Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { DashboardService } from './dashboard.service.js';
import type { KitchenDashboard, OwnerDashboard, WaiterDashboard } from './dashboard.types.js';
import { OwnerDashboardQuery } from './dto/dashboard-query.dto.js';
import { assertNoQuery, KitchenDashboardService } from './kitchen-dashboard.service.js';
import { WaiterDashboardService } from './waiter-dashboard.service.js';

/** The page polls every 30 s; this leaves room for period changes and retries. */
export const DASHBOARD_THROTTLE = { limit: 30, ttl: 60_000 } as const;

/**
 * F18 Owner dashboard (OWNER only), F19 Kitchen dashboard (KITCHEN_STAFF only) and F20 Waiter dashboard (WAITER only).
 * Other roles get 403 (before any database read), guests 401. All read-only and not cached.
 */
@Controller('dashboard')
export class DashboardController {
  constructor(
    private readonly dashboard: DashboardService,
    private readonly kitchenDashboard: KitchenDashboardService,
    private readonly waiterDashboard: WaiterDashboardService,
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

  /** F20: no query parameters (400); personal figures use the session waiter only, never a request value. */
  @Get('waiter')
  @Roles('WAITER')
  @Throttle({ default: DASHBOARD_THROTTLE })
  @Header('Cache-Control', 'no-store')
  waiter(@CurrentStaff() actor: AuthenticatedStaff, @Req() req: Request): Promise<WaiterDashboard> {
    assertNoQuery(req.query, req.originalUrl);
    return this.waiterDashboard.waiter(actor.id, getRequestId(req));
  }
}
