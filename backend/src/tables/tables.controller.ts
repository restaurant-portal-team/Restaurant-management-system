import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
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
import { CurrentStaff, Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { CreateTableDto, RotateOrderingLinkDto, UpdateTableDto } from './dto/tables.dto.js';
import { TablesService } from './tables.service.js';
import { type TableView, type TableWithLink, toWaiterView, type WaiterTableView } from './tables.types.js';

const uuid = new ParseUUIDPipe({ version: undefined });

/** Rotation is sensitive (it invalidates printed QR codes): stricter per-client limit than the global one. */
export const ROTATE_THROTTLE = { limit: 10, ttl: 60_000 } as const;

/**
 * F06 tables. Server-side RBAC: reads OWNER + WAITER (waiters get a minimal view); every mutation OWNER only.
 * KITCHEN_STAFF and unauthenticated callers are rejected by the global guards. Mutations also pass the global
 * Origin (CSRF) guard. All responses are Cache-Control: no-store; ordering links appear only in create/rotate.
 */
@Controller('tables')
export class TablesController {
  constructor(private readonly tables: TablesService) {}

  @Get()
  @Roles('OWNER', 'WAITER')
  @Header('Cache-Control', 'no-store')
  async list(
    @Query() query: Record<string, unknown>,
    @CurrentStaff() staff: AuthenticatedStaff,
  ): Promise<{ tables: TableView[] | WaiterTableView[] }> {
    if (Object.keys(query).length > 0) throw new BadRequestException('GET /tables does not accept query parameters.');
    const tables = await this.tables.list();
    return { tables: staff.role === 'OWNER' ? tables : tables.map(toWaiterView) };
  }

  @Post()
  @Roles('OWNER')
  @Header('Cache-Control', 'no-store')
  create(
    @Body() body: CreateTableDto,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<TableWithLink> {
    return this.tables.create(body, actor, getRequestId(req));
  }

  @Patch(':id')
  @Roles('OWNER')
  @Header('Cache-Control', 'no-store')
  async update(
    @Param('id', uuid) id: string,
    @Body() body: UpdateTableDto,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<{ table: TableView }> {
    return { table: await this.tables.update(id, body, actor, getRequestId(req)) };
  }

  @Post(':id/ordering-link')
  @Roles('OWNER')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: ROTATE_THROTTLE })
  @Header('Cache-Control', 'no-store')
  rotate(
    @Param('id', uuid) id: string,
    @Body() body: RotateOrderingLinkDto,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
  ): Promise<TableWithLink> {
    return this.tables.rotateOrderingLink(id, body, actor, getRequestId(req));
  }
}
