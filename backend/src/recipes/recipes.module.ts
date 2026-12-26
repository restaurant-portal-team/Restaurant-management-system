import { Module } from '@nestjs/common';
import { RecipesController } from './recipes.controller.js';
import { RecipesService } from './recipes.service.js';

/** F10 recipe ingredient mapping (OWNER). */
@Module({
  controllers: [RecipesController],
  providers: [RecipesService],
})
export class RecipesModule {}
