import { IsIn, IsOptional, Matches } from 'class-validator';
import { ORDER_STATUSES, ORDER_VIEWS, type OrderStatusName, type OrderViewName } from '../order-views.types.js';

/** F15 list query. Unknown parameters are rejected by the global ValidationPipe; role rules are in the service. */
export class ListOrdersQuery {
  @IsOptional()
  @IsIn(ORDER_VIEWS, { message: 'view must be all, active or history' })
  view?: OrderViewName;

  @IsOptional()
  @IsIn(ORDER_STATUSES, { message: 'status must be an order status' })
  status?: OrderStatusName;

  /** Nine digits stay inside the database integer range. */
  @IsOptional()
  @Matches(/^[1-9]\d{0,8}$/, { message: 'orderNumber must be a whole number' })
  orderNumber?: string;

  @IsOptional()
  @Matches(/^\d{1,3}$/, { message: 'limit must be a whole number from 1 to 100' })
  limit?: string;

  @IsOptional()
  @Matches(/^[1-9]\d{0,8}$/, { message: 'cursor is invalid' })
  cursor?: string;
}
