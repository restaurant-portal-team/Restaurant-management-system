import { Module } from '@nestjs/common';
import { WaiterController } from './waiter.controller.js';
import { WaiterService } from './waiter.service.js';

@Module({ controllers: [WaiterController], providers: [WaiterService] })
export class WaiterModule {}
