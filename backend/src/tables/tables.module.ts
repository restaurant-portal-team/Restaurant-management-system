import { Module } from '@nestjs/common';
import { TablesController } from './tables.controller.js';
import { TablesService } from './tables.service.js';

/** F06 restaurant tables. resolveOrderableTable (orderable-table.ts) is the internal entry point for F11. */
@Module({
  controllers: [TablesController],
  providers: [TablesService],
  exports: [TablesService],
})
export class TablesModule {}
