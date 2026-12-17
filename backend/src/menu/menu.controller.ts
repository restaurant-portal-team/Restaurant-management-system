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
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { CurrentStaff, Public, Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import {
  CreateCategoryDto,
  CreateMenuItemDto,
  ListMenuItemsQuery,
  UpdateCategoryDto,
  UpdateMenuItemDto,
} from './dto/menu.dto.js';
import { MenuService } from './menu.service.js';
import type { CategoryView, MenuItemView, PublicMenuCategory } from './menu.types.js';

/** Stricter limit for the unauthenticated menu read (per client IP, see the global ThrottlerGuard). */
export const PUBLIC_MENU_THROTTLE = { limit: 60, ttl: 60_000 } as const;

const uuid = new ParseUUIDPipe({ version: undefined });

function rejectQuery(query: Record<string, unknown>, route: string): void {
  if (Object.keys(query).length > 0) throw new BadRequestException(`${route} does not accept query parameters.`);
}

/** F09 Owner category management. OWNER-only (RolesGuard); mutations also pass the global Origin (CSRF) guard. */
@Controller('menu/categories')
@Roles('OWNER')
export class MenuCategoriesController {
  constructor(private readonly menu: MenuService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@Query() query: Record<string, unknown>): Promise<{ categories: CategoryView[] }> {
    rejectQuery(query, 'GET /menu/categories');
    return { categories: await this.menu.listCategories() };
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  async create(
    @Body() body: CreateCategoryDto,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<{ category: CategoryView }> {
    return { category: await this.menu.createCategory(body, actor, getRequestId(req)) };
  }

  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  async update(
    @Param('id', uuid) id: string,
    @Body() body: UpdateCategoryDto,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<{ category: CategoryView }> {
    return { category: await this.menu.updateCategory(id, body, actor, getRequestId(req)) };
  }
}

/** F09 Owner dish management. OWNER-only. No DELETE route: dishes are soft-archived (requirements). */
@Controller('menu-items')
@Roles('OWNER')
export class MenuItemsController {
  constructor(private readonly menu: MenuService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@Query() query: ListMenuItemsQuery): Promise<{ items: MenuItemView[] }> {
    return { items: await this.menu.listItems(query) };
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  async create(
    @Body() body: CreateMenuItemDto,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<{ item: MenuItemView }> {
    return { item: await this.menu.createItem(body, actor, getRequestId(req)) };
  }

  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  async update(
    @Param('id', uuid) id: string,
    @Body() body: UpdateMenuItemDto,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<{ item: MenuItemView }> {
    return { item: await this.menu.updateItem(id, body, actor, getRequestId(req)) };
  }
}

/**
 * F09 PUBLIC customer menu (decision D3): unauthenticated, read-only, throttled. Returns only the PublicMenu allowlist
 * (no stock, recipes, costs, availability flags, archive state or timestamps). Ordering needs the F06 table token (F11).
 */
@Controller('menu')
@Public()
export class PublicMenuController {
  constructor(private readonly menu: MenuService) {}

  @Get()
  @Throttle({ default: PUBLIC_MENU_THROTTLE })
  @Header('Cache-Control', 'no-store')
  async get(@Query() query: Record<string, unknown>): Promise<{ categories: PublicMenuCategory[] }> {
    rejectQuery(query, 'GET /menu');
    return { categories: await this.menu.publicMenu() };
  }
}
