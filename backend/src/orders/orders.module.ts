import { Module } from '@nestjs/common';
import { OrderCancelService } from './order-cancel.service.js';
import { OrderViewsController } from './order-views.controller.js';
import { OrderViewsService } from './order-views.service.js';
import { OrdersController } from './orders.controller.js';
import { OrdersService } from './orders.service.js';

/** F11 customer (guest) order placement, F15 order views and guest tracking, F21 owner cancellation. */
@Module({
  controllers: [OrdersController, OrderViewsController],
  providers: [OrdersService, OrderViewsService, OrderCancelService],
})
export class OrdersModule {}
