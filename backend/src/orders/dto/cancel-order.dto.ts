import { IsString, MaxLength } from 'class-validator';

/**
 * F21 order cancellation body. Unknown fields are rejected by the global ValidationPipe. The reason is normalised and
 * checked in the service (NFC, trimmed, whitespace runs collapsed, no control characters, 3-300 characters); the raw
 * length cap only bounds the work done on untrusted input.
 */
export class CancelOrderDto {
  @IsString()
  @MaxLength(1200)
  reason!: string;
}
