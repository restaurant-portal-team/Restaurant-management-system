import { Body, Controller, Get, Header, Headers, HttpStatus, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { AuthenticatedStaff } from '../auth/auth.types.js';
import { CurrentStaff, Roles } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { CreateAdjustmentDto, ListMovementsQuery } from './dto/inventory.dto.js';
import type { AdjustmentResult, MovementView, StockSummary } from './inventory.types.js';
import { InventoryService } from './inventory.service.js';

/**
 * F08 inventory. OWNER only on the server (RolesGuard) for every route, including idempotent replays; KITCHEN_STAFF,
 * WAITER and guests are rejected by the global guards. POST also passes the global Origin (CSRF) guard.
 * No update/delete routes: inventory movements are append-only. STOCK_OUT is never accepted here (F12 only).
 */
@Controller('inventory')
@Roles('OWNER')
export class InventoryController {
  constructor(private readonly inventory: InventoryService) {}

  /** 201 for a new movement; 200 with replayed: true when the Idempotency-Key matched an earlier identical request. */
  @Post('adjustments')
  @Header('Cache-Control', 'no-store')
  async adjust(
    @Body() body: CreateAdjustmentDto,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentStaff() actor: AuthenticatedStaff,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AdjustmentResult> {
    const result = await this.inventory.adjust(body, key, actor, getRequestId(req));
    res.status(result.replayed ? HttpStatus.OK : HttpStatus.CREATED);
    return result;
  }

  @Get('movements')
  @Header('Cache-Control', 'no-store')
  history(
    @Query() query: ListMovementsQuery,
  ): Promise<{ movements: MovementView[]; nextCursor: string | null; ingredient: StockSummary | null }> {
    return this.inventory.history(query);
  }
}
