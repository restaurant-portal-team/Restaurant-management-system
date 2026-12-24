import { IsIn, IsOptional, Matches } from 'class-validator';
import { type PeriodKey, PERIODS } from '../dashboard-periods.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_MESSAGE = 'must be a date in the format YYYY-MM-DD';

/** F18 dashboard query. Unknown parameters are rejected by the global ValidationPipe; date rules are in the service. */
export class OwnerDashboardQuery {
  @IsOptional()
  @IsIn(PERIODS, { message: `period must be one of: ${PERIODS.join(', ')}` })
  period?: PeriodKey;

  @IsOptional()
  @Matches(DATE, { message: `from ${DATE_MESSAGE}` })
  from?: string;

  @IsOptional()
  @Matches(DATE, { message: `to ${DATE_MESSAGE}` })
  to?: string;
}
