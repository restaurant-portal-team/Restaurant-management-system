import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { MAX_INSTRUCTIONS_LENGTH, MAX_LINE_QUANTITY, MAX_ORDER_LINES } from '../orders.types.js';
import { MAX_TRACKED_ORDERS } from '../order-views.types.js';

/** Token strings are capped here; their canonical format is checked in the service (no oracle for table tokens). */
const TOKEN_MAX = 64;

export class VerifyTableDto {
  @IsString()
  @MaxLength(TOKEN_MAX)
  tableToken!: string;
}

/** F15 (D1): the tokens travel in the body, never in a URL. */
export class TrackOrdersDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_TRACKED_ORDERS)
  @IsString({ each: true })
  @MaxLength(TOKEN_MAX, { each: true })
  trackingTokens!: string[];
}

export class OrderLineDto {
  @IsUUID('all')
  menuItemId!: string;

  @IsInt()
  @Min(1)
  @Max(MAX_LINE_QUANTITY)
  quantity!: number;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_INSTRUCTIONS_LENGTH)
  instructions?: string | null;
}

/**
 * F11 place-order body. Prices, totals, status, payment state and tableId are NOT accepted: the global
 * ValidationPipe (whitelist + forbidNonWhitelisted) rejects any field not declared here with 400.
 */
export class PlaceOrderDto {
  @IsString()
  @MaxLength(TOKEN_MAX)
  tableToken!: string;

  @IsString()
  @MaxLength(TOKEN_MAX)
  trackingToken!: string;

  @IsArray()
  @ArrayMinSize(1, { message: 'Add at least one dish to your order.' })
  @ArrayMaxSize(MAX_ORDER_LINES, {
    message: `An order can contain at most ${String(MAX_ORDER_LINES)} different dishes.`,
  })
  @ValidateNested({ each: true })
  @Type(() => OrderLineDto)
  items!: OrderLineDto[];
}
