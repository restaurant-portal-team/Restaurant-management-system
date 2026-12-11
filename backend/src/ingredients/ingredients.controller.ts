import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { CurrentStaff, Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { CreateIngredientDto, UpdateIngredientDto } from './dto/ingredients.dto.js';
import type { IngredientView } from './ingredients.types.js';
import { IngredientsService } from './ingredients.service.js';

/**
 * F07 ingredient catalog. Every route is OWNER-only on the server (RolesGuard); KITCHEN_STAFF, WAITER and
 * unauthenticated guests are rejected by the global guards. Mutations also pass the global Origin (CSRF) guard.
 * Ingredient and stock data are never exposed through any customer endpoint. No DELETE route (soft archive).
 */
@Controller('ingredients')
@Roles('OWNER')
export class IngredientsController {
  constructor(private readonly ingredients: IngredientsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@Query() query: Record<string, unknown>): Promise<{ ingredients: IngredientView[] }> {
    if (Object.keys(query).length > 0) {
      throw new BadRequestException('GET /ingredients does not accept query parameters.');
    }
    return { ingredients: await this.ingredients.list() };
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  async create(
    @Body() body: CreateIngredientDto,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<{ ingredient: IngredientView }> {
    return { ingredient: await this.ingredients.create(body, actor, getRequestId(req)) };
  }

  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  async update(
    @Param('id', new ParseUUIDPipe({ version: undefined })) id: string,
    @Body() body: UpdateIngredientDto,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<{ ingredient: IngredientView }> {
    return { ingredient: await this.ingredients.update(id, body, actor, getRequestId(req)) };
  }
}
