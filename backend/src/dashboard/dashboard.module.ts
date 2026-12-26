import { Module } from '@nestjs/common';
import { DashboardController } from './dashboard.controller.js';
import { DashboardService } from './dashboard.service.js';
import { KitchenDashboardService } from './kitchen-dashboard.service.js';
import { WaiterDashboardService } from './waiter-dashboard.service.js';

/** F18 Owner, F19 Kitchen and F20 Waiter dashboards (read-only aggregation over orders, payments and ingredients). */
@Module({
  controllers: [DashboardController],
  providers: [DashboardService, KitchenDashboardService, WaiterDashboardService],
})
export class DashboardModule {}
