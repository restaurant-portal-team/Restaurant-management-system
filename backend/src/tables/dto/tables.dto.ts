import { IsBoolean, IsDateString, IsInt, IsOptional, IsString, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { TABLE_LABEL_MAX, TABLE_NUMBER_MAX, TABLE_NUMBER_MIN } from '../tables.types.js';

/*
 * Unknown fields (id, isActive on create, orderingTokenHash, occupancy, ...) are rejected by the global
 * ValidationPipe (whitelist + forbidNonWhitelisted, no implicit conversion: "12" is not a number).
 * Labels are normalised and re-validated in the service (trim, collapse spaces, no control characters).
 */

const NUMBER_MESSAGE = `number must be an integer between ${TABLE_NUMBER_MIN} and ${TABLE_NUMBER_MAX}`;

export class CreateTableDto {
  @IsInt({ message: NUMBER_MESSAGE })
  @Min(TABLE_NUMBER_MIN, { message: NUMBER_MESSAGE })
  @Max(TABLE_NUMBER_MAX, { message: NUMBER_MESSAGE })
  number!: number;

  @IsOptional()
  @IsString()
  @MaxLength(TABLE_LABEL_MAX * 4)
  label?: string | null;
}

/** Fields may be omitted, but explicit null is rejected for number and isActive. */
const present = (_object: object, value: unknown): boolean => value !== undefined;

export class UpdateTableDto {
  @ValidateIf(present)
  @IsInt({ message: NUMBER_MESSAGE })
  @Min(TABLE_NUMBER_MIN, { message: NUMBER_MESSAGE })
  @Max(TABLE_NUMBER_MAX, { message: NUMBER_MESSAGE })
  number?: number;

  /** null clears the label; undefined leaves it unchanged. */
  @ValidateIf((_object, value) => value !== null && value !== undefined)
  @IsString()
  @MaxLength(TABLE_LABEL_MAX * 4)
  label?: string | null;

  @ValidateIf(present)
  @IsBoolean()
  isActive?: boolean;
}

export class RotateOrderingLinkDto {
  /** The orderingLinkIssuedAt the Owner last saw (null if the table never had a link). */
  @ValidateIf((_object, value) => value !== null)
  @IsDateString({ strict: true }, { message: 'expectedIssuedAt must be an ISO 8601 timestamp or null' })
  expectedIssuedAt!: string | null;
}
