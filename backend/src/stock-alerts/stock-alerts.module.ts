import { Module } from '@nestjs/common';
import { StockAlertReconciler } from './stock-alert-reconciler.js';
import { StockAlertsController } from './stock-alerts.controller.js';
import { StockAlertsService } from './stock-alerts.service.js';

/** F17-A: Owner low-stock alerts. Episodes are written by syncStockAlerts inside the F07, F08 and F12 transactions. */
@Module({
  controllers: [StockAlertsController],
  providers: [StockAlertsService, StockAlertReconciler],
})
export class StockAlertsModule {}
