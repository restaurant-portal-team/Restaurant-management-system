import { IsBoolean, IsIn, IsOptional, IsString, Length, MaxLength, ValidateIf } from 'class-validator';
import { INGREDIENT_UNITS, type IngredientUnit } from '../quantity.js';

/*
 * Unknown fields (id, nameKey, stockQuantity on update, isArchived on create, unitCost, ...) are rejected by the global
 * ValidationPipe (whitelist + forbidNonWhitelisted). Quantities are decimal STRINGS; JSON numbers are rejected.
 * The service normalises names (NFC + trim/collapse) and validates quantities exactly per unit.
 */

const UNIT_MESSAGE = 'unit must be G, ML or PCS';
const present = (_object: object, value: unknown): boolean => value !== undefined;

export class CreateIngredientDto {
  @IsString()
  @Length(1, 400)
  name!: string;

  @IsIn(INGREDIENT_UNITS, { message: UNIT_MESSAGE })
  unit!: IngredientUnit;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  initialStock?: string;

  @IsString()
  @MaxLength(20)
  minimumStock!: string;
}

export class UpdateIngredientDto {
  @ValidateIf(present)
  @IsString()
  @Length(1, 400)
  name?: string;

  @ValidateIf(present)
  @IsIn(INGREDIENT_UNITS, { message: UNIT_MESSAGE })
  unit?: IngredientUnit;

  @ValidateIf(present)
  @IsString()
  @MaxLength(20)
  minimumStock?: string;

  @ValidateIf(present)
  @IsBoolean()
  isArchived?: boolean;
}
