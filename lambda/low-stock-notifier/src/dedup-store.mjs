import { randomUUID } from 'node:crypto';
import { UpdateItemCommand } from '@aws-sdk/client-dynamodb';

/** Longer than the function timeout (60 s): a running invocation can never lose its claim to another one. */
export const LEASE_MS = 90_000;
/** After a permanent failure nobody calls SES for this event again while SQS moves it to the dead-letter queue. */
export const FAILURE_HOLD_MS = 30 * 60_000;
/** Queue (4 days) + dead-letter queue (14 days) + redrive time. DynamoDB may delete later; nothing depends on it. */
export const RETENTION_SECONDS = 30 * 24 * 60 * 60;
const CALL_TIMEOUT_MS = 5_000;
const RATE_KEY = 'rate#ses';

const isConditionFailure = (error) => error?.name === 'ConditionalCheckFailedException';

/**
 * Deduplication and SES rate state in one on-demand table (partition key eventId, TTL attribute expiresAt in seconds).
 * Statuses: PROCESSING (claimed until leaseUntil), SENT (final), RETRYABLE (claimable now), FAILED (claimable after the
 * hold). Every change after the claim requires the claim token, so an expired worker cannot overwrite a newer one.
 */
export function createDedupStore({ client, tableName, now = Date.now }) {
  const ttl = () => ({ N: String(Math.floor(now() / 1000) + RETENTION_SECONDS) });
  const update = (input) =>
    client.send(new UpdateItemCommand({ TableName: tableName, ...input }), {
      abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });

  /** False when another worker owns the event by now. */
  async function finish(claim, status, leaseUntil, code) {
    try {
      await update({
        Key: { eventId: { S: claim.eventId } },
        UpdateExpression: 'SET #s = :status, leaseUntil = :lease, outcome = :code, expiresAt = :ttl',
        ConditionExpression: 'claimToken = :token AND #s = :processing',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':status': { S: status },
          ':lease': { N: String(leaseUntil) },
          ':code': { S: code },
          ':ttl': ttl(),
          ':token': { S: claim.token },
          ':processing': { S: 'PROCESSING' },
        },
      });
      return true;
    } catch (error) {
      if (isConditionFailure(error)) return false;
      throw error;
    }
  }

  return {
    /** { kind: 'claimed', claim } | { kind: 'sent' } | { kind: 'busy' } */
    async claim(eventId) {
      const token = randomUUID();
      try {
        await update({
          Key: { eventId: { S: eventId } },
          UpdateExpression: 'SET #s = :processing, claimToken = :token, leaseUntil = :lease, expiresAt = :ttl',
          ConditionExpression: 'attribute_not_exists(eventId) OR (#s <> :sent AND leaseUntil <= :now)',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: {
            ':processing': { S: 'PROCESSING' },
            ':sent': { S: 'SENT' },
            ':token': { S: token },
            ':lease': { N: String(now() + LEASE_MS) },
            ':now': { N: String(now()) },
            ':ttl': ttl(),
          },
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        });
        return { kind: 'claimed', claim: { eventId, token } };
      } catch (error) {
        if (!isConditionFailure(error)) throw error;
        return { kind: error.Item?.status?.S === 'SENT' ? 'sent' : 'busy' };
      }
    },
    markSent: (claim) => finish(claim, 'SENT', 0, 'SENT'),
    release: (claim, code) => finish(claim, 'RETRYABLE', 0, code),
    markFailed: (claim, code) => finish(claim, 'FAILED', now() + FAILURE_HOLD_MS, code),

    /**
     * One send slot for all concurrent invocations: returns 0 when the slot is ours, otherwise the time to wait.
     * Lambda concurrency alone does not limit the rate, because one invocation can send several emails per second.
     */
    async takeSendSlot(intervalMs) {
      if (intervalMs === 0) return 0;
      const at = now();
      try {
        await update({
          Key: { eventId: { S: RATE_KEY } },
          UpdateExpression: 'SET nextAt = :next, expiresAt = :ttl',
          ConditionExpression: 'attribute_not_exists(eventId) OR nextAt <= :now',
          ExpressionAttributeValues: {
            ':next': { N: String(at + intervalMs) },
            ':now': { N: String(at) },
            ':ttl': ttl(),
          },
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        });
        return 0;
      } catch (error) {
        if (!isConditionFailure(error)) throw error;
        const nextAt = Number(error.Item?.nextAt?.N);
        // Never longer than the interval, even if another machine's clock is wrong.
        return Number.isFinite(nextAt) ? Math.min(intervalMs, Math.max(1, nextAt - at)) : intervalMs;
      }
    },
  };
}
