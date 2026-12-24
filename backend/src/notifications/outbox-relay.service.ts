import { randomUUID } from 'node:crypto';
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { errorCode } from '../common/error-code.js';
import { PeriodicTask } from '../common/periodic-task.js';
import type { AppConfig } from '../config/env.validation.js';
import { decimalToThousandths, fromThousandths, type IngredientUnit, stockStatus } from '../ingredients/quantity.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SqsPublisher } from './sqs-publisher.js';
import {
  type AlertSeverity,
  buildStockEmailMessage,
  isPlainEmail,
  type StockEmailMessage,
} from './stock-email-message.js';

export const RELAY_INTERVAL_MS = 15_000;
/** Long enough for the re-check transaction plus one bounded publication (10 s). */
export const LEASE_MS = 60_000;
export const EVENTS_PER_RUN = 10;
/** With the backoff below, an event fails for good after roughly five to six hours. */
export const MAX_ATTEMPTS = 12;
/** Events not published within this time (for example while email was disabled) are obsolete. */
export const EVENT_MAX_AGE_MS = 24 * 60 * 60_000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const TX_OPTIONS = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 10_000 } as const;

export type RunResult = 'published' | 'superseded' | 'deferred' | 'failed' | 'lease_lost';

interface ClaimedEvent {
  id: string;
  alert_id: string;
  severity: AlertSeverity;
  attempts: number;
  activated_at: Date;
}

interface AlertState {
  severity: AlertSeverity;
  resolved: boolean;
  name: string;
  unit: IngredientUnit;
  stock: string;
  minimum: string;
  is_archived: boolean;
}

type Review =
  | { kind: 'publish'; message: StockEmailMessage }
  | { kind: 'superseded'; code: string; owned: boolean }
  | { kind: 'owner_problem'; code: string };

/** Exponential backoff, capped at one hour, of which the last half is random. */
export function backoffMs(attempts: number, random: () => number = Math.random): number {
  const full = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
  return Math.round(full / 2 + (full / 2) * random());
}

/**
 * F17-B outbox relay: moves committed email events to SQS. It never touches inventory, so nothing here can undo a stock
 * change. Three short steps per event, with no database lock held during the AWS call:
 *   1. claim: one UPDATE takes the oldest due event (FOR UPDATE SKIP LOCKED) and stores a new random lease token;
 *   2. review: lock the ALERT row, then re-read everything. An event whose episode ended, whose ingredient was archived,
 *      whose severity no longer applies or that is too old becomes SUPERSEDED in the same transaction. The alert lock
 *      orders this against a concurrent stock change: whichever commits second sees the other (and may reactivate);
 *   3. publish, then record the outcome only WHERE the lease token is still ours (fencing). A worker whose lease was
 *      taken over changes nothing.
 * Delivery to SQS is at least once: a crash or timeout after SQS accepted the message leads to a second message with the
 * same event id, which the consumer deduplicates. The stock can still change between steps 2 and 3; therefore emails
 * present the values as a timestamped snapshot.
 */
@Injectable()
export class OutboxRelayService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('StockEmailRelay');
  private readonly task = new PeriodicTask(
    () => this.run(),
    RELAY_INTERVAL_MS,
    (error) => {
      this.logger.error(`stock_email_relay_failed code=${errorCode(error)}`);
    },
  );
  private stopping = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly publisher: SqsPublisher,
    private readonly config: ConfigService<AppConfig, true>,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.get('NODE_ENV', { infer: true }) === 'test') return;
    if (!this.enabled()) {
      this.logger.log('stock_email_disabled');
      return;
    }
    this.task.start(RELAY_INTERVAL_MS);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    await this.task.stop();
  }

  /** Handles due events one by one. A publication failure ends the run, so an outage is not hammered. */
  async run(): Promise<RunResult[]> {
    const results: RunResult[] = [];
    while (this.enabled() && !this.stopping && results.length < EVENTS_PER_RUN) {
      const result = await this.next();
      if (result === null) break;
      results.push(result);
      if (result === 'deferred' || result === 'failed') break;
    }
    return results;
  }

  private enabled(): boolean {
    return this.config.get('STOCK_EMAIL_ENABLED', { infer: true });
  }

  private async next(): Promise<RunResult | null> {
    const token = randomUUID();
    const event = await this.claim(token);
    if (event === null) return null;
    // Only after repeated crashes between claim and outcome.
    if (event.attempts > MAX_ATTEMPTS) return this.fail(event, token, 'ATTEMPTS_EXHAUSTED');

    const review = await this.review(event, token);
    if (review.kind === 'superseded') {
      if (!review.owned) return this.leaseLost(event);
      this.logger.log(`stock_email_superseded event=${event.id} reason=${review.code}`);
      return 'superseded';
    }
    if (review.kind === 'owner_problem') return this.fail(event, token, review.code);

    try {
      await this.publisher.publish(review.message);
    } catch (error: unknown) {
      return this.fail(event, token, errorCode(error));
    }
    const recorded = await this.finish(event.id, token, {
      status: 'PUBLISHED',
      publishedAt: new Date(),
      lastOutcomeCode: null,
    });
    if (!recorded) return this.leaseLost(event);
    // Accepted by SQS. Not proof of an email: SES acceptance and inbox delivery happen later and elsewhere.
    this.logger.log(
      `stock_email_queued event=${event.id} severity=${event.severity} attempt=${String(event.attempts)}`,
    );
    return 'published';
  }

  private async claim(token: string): Promise<ClaimedEvent | null> {
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + LEASE_MS);
    const rows = await this.prisma.$queryRaw<ClaimedEvent[]>`
      UPDATE notification_outbox
         SET lease_token = ${token}::uuid, lease_until = ${leaseUntil}::timestamptz, attempts = attempts + 1
       WHERE id = (SELECT id FROM notification_outbox
                    WHERE status = 'PENDING' AND available_at <= ${now}::timestamptz
                      AND (lease_until IS NULL OR lease_until < ${now}::timestamptz)
                    ORDER BY available_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id::text AS id, alert_id::text AS alert_id, severity::text AS severity, attempts, activated_at`;
    return rows[0] ?? null;
  }

  private review(event: ClaimedEvent, token: string): Promise<Review> {
    return this.prisma.$transaction(async (tx): Promise<Review> => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
      await tx.$executeRaw`SELECT 1 FROM stock_alerts WHERE id = ${event.alert_id}::uuid FOR UPDATE`;
      // A separate statement, so it sees everything committed before the lock was granted.
      const state = (
        await tx.$queryRaw<AlertState[]>`
          SELECT a.severity::text AS severity, a.resolved_at IS NOT NULL AS resolved, i.name, i.unit::text AS unit,
                 i.stock_quantity::text AS stock, i.minimum_stock::text AS minimum, i.is_archived
            FROM stock_alerts a JOIN ingredients i ON i.id = a.ingredient_id
           WHERE a.id = ${event.alert_id}::uuid`
      )[0];
      const now = new Date();
      const obsolete = obsoleteReason(event, state, now);
      if (state === undefined || obsolete !== null) {
        const code = obsolete ?? 'ALERT_RESOLVED';
        const { count } = await tx.notificationOutbox.updateMany({
          where: { id: event.id, status: 'PENDING', leaseToken: token },
          data: { status: 'SUPERSEDED', lastOutcomeCode: code, leaseToken: null, leaseUntil: null },
        });
        return { kind: 'superseded', code, owned: count === 1 };
      }

      const owners = await tx.user.findMany({
        where: { role: 'OWNER', isActive: true },
        select: { email: true },
        take: 2,
      });
      const [owner] = owners;
      if (owner === undefined) return { kind: 'owner_problem', code: 'OWNER_MISSING' };
      if (owners.length > 1) return { kind: 'owner_problem', code: 'OWNER_AMBIGUOUS' };
      if (!isPlainEmail(owner.email)) return { kind: 'owner_problem', code: 'OWNER_EMAIL_INVALID' };
      return {
        kind: 'publish',
        message: buildStockEmailMessage({
          eventId: event.id,
          severity: event.severity,
          occurredAt: event.activated_at,
          now,
          email: owner.email,
          ingredient: {
            name: state.name,
            unit: state.unit,
            stockQuantity: fromThousandths(decimalToThousandths(state.stock)),
            minimumStock: fromThousandths(decimalToThousandths(state.minimum)),
          },
        }),
      };
    }, TX_OPTIONS);
  }

  /** Schedules the next attempt, or ends the event as FAILED (visible in the log and the table) after the last one. */
  private async fail(event: ClaimedEvent, token: string, code: string): Promise<RunResult> {
    const exhausted = event.attempts >= MAX_ATTEMPTS;
    const recorded = await this.finish(event.id, token, {
      ...(exhausted
        ? { status: 'FAILED' as const }
        : { availableAt: new Date(Date.now() + backoffMs(event.attempts)) }),
      lastOutcomeCode: code,
    });
    if (!recorded) return this.leaseLost(event);
    this.logger.error(
      `${exhausted ? 'stock_email_failed_permanently' : 'stock_email_publish_failed'} event=${event.id} code=${code} attempt=${String(event.attempts)}`,
    );
    return exhausted ? 'failed' : 'deferred';
  }

  /** Records an outcome and releases the lease, only while this worker still owns the event. */
  private async finish(
    id: string,
    token: string,
    outcome: {
      status?: 'PUBLISHED' | 'FAILED';
      publishedAt?: Date;
      availableAt?: Date;
      lastOutcomeCode: string | null;
    },
  ): Promise<boolean> {
    const { count } = await this.prisma.notificationOutbox.updateMany({
      where: { id, status: 'PENDING', leaseToken: token },
      data: { ...outcome, leaseToken: null, leaseUntil: null },
    });
    return count === 1;
  }

  private leaseLost(event: ClaimedEvent): RunResult {
    this.logger.warn(`stock_email_lease_lost event=${event.id} attempt=${String(event.attempts)}`);
    return 'lease_lost';
  }
}

function obsoleteReason(event: ClaimedEvent, state: AlertState | undefined, now: Date): string | null {
  if (state === undefined || state.resolved) return 'ALERT_RESOLVED';
  if (state.is_archived) return 'INGREDIENT_ARCHIVED';
  // Both the episode and the stock itself must still have the event's severity: the email never says something else.
  const status = stockStatus(decimalToThousandths(state.stock), decimalToThousandths(state.minimum));
  if (state.severity !== event.severity || status !== event.severity) return 'SEVERITY_CHANGED';
  if (now.getTime() - event.activated_at.getTime() > EVENT_MAX_AGE_MS) return 'EXPIRED';
  return null;
}
