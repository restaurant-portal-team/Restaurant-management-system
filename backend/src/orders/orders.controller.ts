import { Body, Controller, Header, HttpCode, Post, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { Public } from '../auth/decorators.js';
import { getRequestId } from '../common/request-id.middleware.js';
import { PlaceOrderDto, TrackOrdersDto, VerifyTableDto } from './dto/order.dto.js';
import { OrdersService, type PlaceOrderResult } from './orders.service.js';
import type { CustomerOrderView } from './orders.types.js';

/** Decision D6: per-client limits for the public guest endpoints. */
export const PLACE_ORDER_THROTTLE = { limit: 10, ttl: 60_000 } as const;
export const VERIFY_TABLE_THROTTLE = { limit: 30, ttl: 60_000 } as const;
/** F15 (D7): phones poll every 10 s and all share the restaurant's Wi-Fi address. */
export const TRACK_ORDERS_THROTTLE = { limit: 300, ttl: 60_000 } as const;

/**
 * F11 guest ordering API (decision A2: no customer accounts). PUBLIC, but every request must carry the table's
 * ordering token (F06 QR link) in the JSON body, and both POSTs pass the global Origin (CSRF) guard. The response is
 * an allowlisted customer view: no stock, recipes, ingredient requirements, staff data, internal ids or hashes.
 */
@Controller('orders')
@Public()
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Post('verify-table')
  @HttpCode(200)
  @Throttle({ default: VERIFY_TABLE_THROTTLE })
  @Header('Cache-Control', 'no-store')
  async verifyTable(
    @Body() body: VerifyTableDto,
    @Req() request: Request,
  ): Promise<{ table: { number: number; label: string | null } }> {
    return { table: await this.orders.verifyTable(body.tableToken, getRequestId(request)) };
  }

  /** F15: status of the orders placed from this phone. Unknown tokens are left out without a hint. */
  @Post('track')
  @HttpCode(200)
  @Throttle({ default: TRACK_ORDERS_THROTTLE })
  @Header('Cache-Control', 'no-store')
  async track(@Body() body: TrackOrdersDto): Promise<{ orders: CustomerOrderView[] }> {
    return { orders: await this.orders.trackOrders(body.trackingTokens) };
  }

  @Post()
  @Throttle({ default: PLACE_ORDER_THROTTLE })
  @Header('Cache-Control', 'no-store')
  async place(
    @Body() body: PlaceOrderDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PlaceOrderResult> {
    const result = await this.orders.placeOrder(body, getRequestId(request));
    // D5: an idempotent retry returns the existing order with 200 instead of 201 Created.
    response.status(result.replayed ? 200 : 201);
    return result;
  }
}
