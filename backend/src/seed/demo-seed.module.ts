import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnv } from '../config/env.validation.js';
import { IngredientsService } from '../ingredients/ingredients.service.js';
import { MenuService } from '../menu/menu.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RecipesService } from '../recipes/recipes.service.js';
import { StaffService } from '../staff/staff.service.js';
import { TablesService } from '../tables/tables.service.js';

/**
 * F21 demo seed context: ONLY the configuration, Prisma and the five services the seed writes through. Unlike
 * AppModule it has no HTTP guards and no background work - in particular no StockAlertReconciler and no
 * OutboxRelayService, whose startup hooks would otherwise run (and could write) as soon as the context starts. The
 * only startup hook left is PrismaService's read-only session time-zone check.
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      envFilePath: ['.env'],
      validate: validateEnv,
    }),
    PrismaModule,
  ],
  providers: [
    TablesService,
    IngredientsService,
    MenuService,
    RecipesService,
    StaffService,
  ],
})
export class DemoSeedModule {}
