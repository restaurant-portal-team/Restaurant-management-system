import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsInt,
  IsUUID,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { MAX_ALERTS } from '../stock-alerts.types.js';

export class ReadAlertItem {
  @IsUUID(undefined, { message: 'id must be a UUID' })
  id!: string;

  @IsInt({ message: 'version must be a whole number' })
  @Min(1)
  @Max(2_147_483_647)
  version!: number;
}

/** The reader and the time come from the server and are not accepted here. */
export class MarkAlertsReadDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ALERTS)
  @ArrayUnique((item: unknown) => String((item as { id?: unknown } | null)?.id).toLowerCase(), {
    message: 'alerts must not repeat an id',
  })
  @ValidateNested({ each: true })
  @Type(() => ReadAlertItem)
  alerts!: ReadAlertItem[];
}
