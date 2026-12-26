import { IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, ValidateIf } from 'class-validator';
import { ADJUSTMENT_TYPES, type AdjustmentType, MOVEMENT_TYPES, type MovementType } from '../inventory.types.js';

/*
 * Unknown fields (unitCost, stockQuantity, balanceAfter, actorId, STOCK_OUT/orderId, ...) are rejected by the global
 * ValidationPipe (whitelist + forbidNonWhitelisted). Quantities are decimal STRINGS; the service applies the exact F07
 * quantity rules and the per-type field rules (required / forbidden fields) independently.
 */
const present = (_object: object, value: unknown): boolean => value !== undefined;

export class CreateAdjustmentDto {
  @IsUUID('all', { message: 'ingredientId must be a UUID' })
  ingredientId!: string;

  @IsIn(ADJUSTMENT_TYPES, { message: 'type must be STOCK_IN, WASTE or ADJUSTMENT' })
  type!: AdjustmentType;

  @ValidateIf(present)
  @IsString()
  @MaxLength(20)
  quantity?: string;

  @ValidateIf(present)
  @IsString()
  @MaxLength(20)
  countedStock?: string;

  @IsString()
  @MaxLength(20)
  expectedStock!: string;

  @IsString()
  @Matches(/^\d{1,19}$/, { message: 'expectedStockVersion must be a decimal string' })
  expectedStockVersion!: string;

  @ValidateIf(present)
  @IsString()
  @MaxLength(1200)
  reason?: string;
}

export class ListMovementsQuery {
  @IsOptional()
  @IsUUID('all', { message: 'ingredientId must be a UUID' })
  ingredientId?: string;

  @IsOptional()
  @IsIn(MOVEMENT_TYPES, { message: 'type must be a movement type' })
  type?: MovementType;

  @IsOptional()
  @Matches(/^\d{1,3}$/, { message: 'limit must be a whole number from 1 to 100' })
  limit?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;
}
