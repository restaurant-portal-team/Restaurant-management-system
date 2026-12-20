import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { CurrentStaff, Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { ReplaceRecipeDto } from './dto/recipe.dto.js';
import { type ReplaceRecipeResult, RecipesService } from './recipes.service.js';
import type { RecipeView } from './recipes.types.js';

const uuid = new ParseUUIDPipe({ version: undefined });

/**
 * F10 recipe editor API. OWNER-only (RolesGuard); PUT also passes the global Origin (CSRF) guard. Recipes are never
 * exposed through public routes (the F09 public menu has an explicit allowlist).
 */
@Controller('menu-items')
@Roles('OWNER')
export class RecipesController {
  constructor(private readonly recipes: RecipesService) {}

  @Get(':id/recipe')
  @Header('Cache-Control', 'no-store')
  async get(@Param('id', uuid) id: string, @Query() query: Record<string, unknown>): Promise<{ recipe: RecipeView }> {
    if (Object.keys(query).length > 0) {
      throw new BadRequestException('GET /menu-items/:id/recipe does not accept query parameters.');
    }
    return { recipe: await this.recipes.getRecipe(id) };
  }

  @Put(':id/recipe')
  @Header('Cache-Control', 'no-store')
  async replace(
    @Param('id', uuid) id: string,
    @Body() body: ReplaceRecipeDto,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<ReplaceRecipeResult> {
    return this.recipes.replaceRecipe(id, body, actor, getRequestId(req));
  }
}
