import { Module } from '@nestjs/common';
import { MenuCategoriesController, MenuItemsController, PublicMenuController } from './menu.controller.js';
import { MenuService } from './menu.service.js';

/** F09 menu categories and dishes (OWNER) plus the public read-only customer menu. */
@Module({
  controllers: [MenuCategoriesController, MenuItemsController, PublicMenuController],
  providers: [MenuService],
  exports: [MenuService],
})
export class MenuModule {}
