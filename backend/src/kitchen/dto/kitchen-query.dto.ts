import { IsIn, IsOptional } from 'class-validator';
import { KITCHEN_QUEUE_STATUSES, type KitchenQueueStatus } from '../kitchen.types.js';

/** F13: which kitchen list to return. Absent = PENDING (the F12 behaviour); SERVED/CANCELLED are not kitchen lists. */
export class KitchenOrdersQuery {
  @IsOptional()
  @IsIn(KITCHEN_QUEUE_STATUSES, { message: 'status must be one of PENDING, PREPARING, READY' })
  status?: KitchenQueueStatus;
}
