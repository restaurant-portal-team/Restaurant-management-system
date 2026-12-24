import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { ITEM_STATUSES, type ItemStatus, SORT_ORDER_MAX } from '../menu.types.js';

/*
 * Unknown fields (id, nameKey, imageUrl, isAvailable on create, createdAt, ...) are rejected by the global
 * ValidationPipe (whitelist + forbidNonWhitelisted). Prices are decimal STRINGS (JSON numbers are rejected); the
 * service validates them exactly. Names are normalised by the service (NFC + F02 rules).
 */

const present = (_object: object, value: unknown): boolean => value !== undefined;
const presentNotNull = (_object: object, value: unknown): boolean => value !== undefined && value !== null;

export class CreateCategoryDto {
  @IsString()
  @Length(1, 400)
  name!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(SORT_ORDER_MAX)
  sortOrder?: number;
}

export class UpdateCategoryDto {
  @ValidateIf(present)
  @IsString()
  @Length(1, 400)
  name?: string;

  @ValidateIf(present)
  @IsInt()
  @Min(0)
  @Max(SORT_ORDER_MAX)
  sortOrder?: number;

  @ValidateIf(present)
  @IsBoolean()
  isActive?: boolean;
}

export class CreateMenuItemDto {
  @IsString()
  @Length(1, 400)
  name!: string;

  @IsUUID('all')
  categoryId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsString()
  @MaxLength(20)
  price!: string;
}

export class UpdateMenuItemDto {
  @ValidateIf(present)
  @IsString()
  @Length(1, 400)
  name?: string;

  @ValidateIf(present)
  @IsUUID('all')
  categoryId?: string;

  /** null or "" clears the description. */
  @ValidateIf(presentNotNull)
  @IsString()
  @MaxLength(2000)
  description?: string | null;

  @ValidateIf(present)
  @IsString()
  @MaxLength(20)
  price?: string;

  @ValidateIf(present)
  @IsBoolean()
  isAvailable?: boolean;

  @ValidateIf(present)
  @IsBoolean()
  isArchived?: boolean;
}

export class ListMenuItemsQuery {
  @IsOptional()
  @IsUUID('all')
  categoryId?: string;

  @IsOptional()
  @IsIn(ITEM_STATUSES)
  status?: ItemStatus;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  q?: string;
}
