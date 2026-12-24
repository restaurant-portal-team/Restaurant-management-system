import { Module } from '@nestjs/common';
import { OrderViewsController } from './order-views.controller.js';
import { OrderViewsService } from './order-views.service.js';
import { OrdersController } from './orders.controller.js';
import { OrdersService } from './orders.service.js';

/** F11 customer (guest) order placement and F15 order views and guest tracking. */
@Module({
  controllers: [OrdersController, OrderViewsController],
  providers: [OrdersService, OrderViewsService],
})
export class OrdersModule {}
