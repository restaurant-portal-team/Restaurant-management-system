import { Module } from '@nestjs/common';
import { DashboardController } from './dashboard.controller.js';
import { DashboardService } from './dashboard.service.js';
import { KitchenDashboardService } from './kitchen-dashboard.service.js';

/** F18 Owner dashboard and F19 Kitchen dashboard (read-only aggregation over orders, payments and ingredients). */
@Module({
  controllers: [DashboardController],
  providers: [DashboardService, KitchenDashboardService],
})
export class DashboardModule {}
