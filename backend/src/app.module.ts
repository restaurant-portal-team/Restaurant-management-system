import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AuthModule } from './auth/auth.module.js';
import { OriginGuard, RolesGuard, SessionAuthGuard } from './auth/guards.js';
import { BillingModule } from './billing/billing.module.js';
import { AllExceptionsFilter } from './common/all-exceptions.filter.js';
import { RequestIdMiddleware } from './common/request-id.middleware.js';
import { type AppConfig, validateEnv } from './config/env.validation.js';
import { DashboardModule } from './dashboard/dashboard.module.js';
import { HealthModule } from './health/health.module.js';
import { IngredientsModule } from './ingredients/ingredients.module.js';
import { InventoryModule } from './inventory/inventory.module.js';
import { KitchenModule } from './kitchen/kitchen.module.js';
import { MenuModule } from './menu/menu.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { OrdersModule } from './orders/orders.module.js';
import { RecipesModule } from './recipes/recipes.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { StaffModule } from './staff/staff.module.js';
import { StockAlertsModule } from './stock-alerts/stock-alerts.module.js';
import { TablesModule } from './tables/tables.module.js';
import { WaiterModule } from './waiter/waiter.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      // Runtime reads ONLY backend/.env. Migration credentials live in backend/.env.migrate.
      envFilePath: ['.env'],
      ignoreEnvFile: process.env.NODE_ENV === 'test',
      validate: validateEnv,
    }),
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfig, true>) => [
        {
          ttl: config.get('THROTTLE_TTL_MS', { infer: true }),
          limit: config.get('THROTTLE_LIMIT', { infer: true }),
        },
      ],
    }),
    PrismaModule,
    AuthModule,
    HealthModule,
    StaffModule,
    TablesModule,
    IngredientsModule,
    InventoryModule,
    MenuModule,
    RecipesModule,
    OrdersModule,
    KitchenModule,
    WaiterModule,
    BillingModule,
    StockAlertsModule,
    NotificationsModule,
    DashboardModule,
  ],
  providers: [
    // Order matters: rate limit -> CSRF origin check -> authentication (deny by default) -> roles.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: OriginGuard },
    { provide: APP_GUARD, useClass: SessionAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*path');
  }
}
