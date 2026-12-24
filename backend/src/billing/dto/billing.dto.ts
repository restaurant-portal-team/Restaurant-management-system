import { IsIn, IsOptional, IsString, Matches, MaxLength, ValidateIf } from 'class-validator';
import { DISCOUNT_REASON_MAX, PAYMENT_STATES, type PaymentState } from '../billing.types.js';

export const DISCOUNT_MESSAGE =
  'discount must be a decimal string of 0 or more with at most 2 decimal places (for example "100" or "100.50")';

/** Unknown or repeated parameters are rejected by the global ValidationPipe. */
export class ListBillingQuery {
  @IsOptional()
  @IsIn(PAYMENT_STATES, { message: 'payment must be UNPAID or PAID' })
  payment?: PaymentState;

  @IsOptional()
  @Matches(/^\d{1,3}$/, { message: 'limit must be a whole number from 1 to 100' })
  limit?: string;

  /** An order number; nine digits stay inside the database integer range. */
  @IsOptional()
  @Matches(/^[1-9]\d{0,8}$/, { message: 'cursor is invalid' })
  cursor?: string;
}

/** Fields may be omitted, but explicit null is rejected. */
const present = (_object: object, value: unknown): boolean => value !== undefined;

/** The total, method, actor, time and payment status are decided by the server and are not accepted here. */
export class RecordPaymentDto {
  @ValidateIf(present)
  @IsString({ message: DISCOUNT_MESSAGE })
  @Matches(/^(0|[1-9]\d{0,7})(\.\d{1,2})?$/, { message: DISCOUNT_MESSAGE })
  discount?: string;

  /** Trimmed and checked again in the service. */
  @ValidateIf(present)
  @IsString()
  @MaxLength(DISCOUNT_REASON_MAX * 4)
  discountReason?: string;
}
