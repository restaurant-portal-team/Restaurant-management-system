import { SendEmailCommand } from '@aws-sdk/client-sesv2';
import { renderEmail } from './email-template.mjs';
import { InvalidMessageError, parseMessage } from './validation.mjs';

const SEND_TIMEOUT_MS = 10_000;
/** Time one record may need: claim, waiting for a slot, one send, recording the result. */
const RECORD_BUDGET_MS = 27_000;
/** Time one more send attempt after throttling may need. */
const RETRY_BUDGET_MS = 22_000;
const MAX_SLOT_WAIT_MS = 5_000;
const MAX_THROTTLE_RETRIES = 2;

const THROTTLED = new Set(['TooManyRequestsException', 'ThrottlingException', 'Throttling', 'LimitExceededException']);

/**
 * throttled: slow down and retry. permanent: SES refused the request itself (for example an unverified address or
 * missing permission), so repeating it is useless until a person fixes the cause. retryable: everything else, including
 * timeouts, after which SES may still have accepted the email.
 */
export function classify(error) {
  const status = error?.$metadata?.httpStatusCode;
  if (THROTTLED.has(error?.name) || status === 429) return 'throttled';
  return typeof status === 'number' && status >= 400 && status < 500 ? 'permanent' : 'retryable';
}

/** Error names only: AWS messages can contain email addresses. */
const codeOf = (error) => (/^\w{1,64}$/.test(error?.name ?? '') ? error.name : 'UNKNOWN');

/**
 * Processes one SQS batch and reports each record separately (ReportBatchItemFailures). A reported record becomes
 * visible again after the visibility timeout and reaches the dead-letter queue after maxReceiveCount.
 */
export function createProcessor({
  ses,
  store,
  config,
  log,
  now = Date.now,
  sleep = defaultSleep,
  random = Math.random,
}) {
  async function waitForSlot() {
    const deadline = now() + MAX_SLOT_WAIT_MS;
    for (;;) {
      const wait = await store.takeSendSlot(config.minIntervalMs);
      if (wait === 0) return true;
      if (now() + wait > deadline) return false;
      await sleep(wait + Math.floor(random() * 50));
    }
  }

  function send(message) {
    const { subject, text, html } = renderEmail(message, config.timeZone);
    const content = (Data) => ({ Data, Charset: 'UTF-8' });
    return ses.send(
      new SendEmailCommand({
        FromEmailAddress: config.fromEmail,
        Destination: { ToAddresses: [message.recipient.email] },
        Content: { Simple: { Subject: content(subject), Body: { Text: content(text), Html: content(html) } } },
      }),
      { abortSignal: AbortSignal.timeout(SEND_TIMEOUT_MS) },
    );
  }

  /** Returns 'ok' (delete the SQS message), 'retry' (keep it) or 'throttled' (keep it and stop the batch). */
  async function handle(record, remainingMs) {
    let message;
    try {
      message = parseMessage(record.body);
    } catch (error) {
      if (!(error instanceof InvalidMessageError)) throw error;
      log('error', 'message_invalid', { sqsMessageId: record.messageId, field: error.field });
      return 'retry';
    }
    const { eventId } = message;
    const expired = () => Date.parse(message.expiresAt) <= now();
    if (expired()) {
      log('warn', 'message_expired', { eventId });
      return 'ok';
    }

    const claimed = await store.claim(eventId);
    if (claimed.kind === 'sent') {
      log('info', 'duplicate_skipped', { eventId });
      return 'ok';
    }
    if (claimed.kind === 'busy') {
      log('info', 'event_busy', { eventId });
      return 'retry';
    }
    const { claim } = claimed;

    for (let retries = 0; ; retries += 1) {
      // A DynamoDB error here is not an SES answer: it leaves the claim to expire, and the record is tried again.
      if (!(await waitForSlot())) {
        await store.release(claim, 'NO_SEND_SLOT');
        log('warn', 'send_slot_unavailable', { eventId });
        return 'throttled';
      }
      if (expired()) {
        await store.release(claim, 'EXPIRED');
        log('warn', 'message_expired', { eventId });
        return 'ok';
      }
      let result;
      try {
        result = await send(message);
      } catch (error) {
        const kind = classify(error);
        const code = codeOf(error);
        if (kind === 'throttled' && retries < MAX_THROTTLE_RETRIES && remainingMs() > RETRY_BUDGET_MS) {
          log('warn', 'send_throttled', { eventId, code });
          await sleep(1_000 * 2 ** retries * (0.5 + random() / 2));
          continue;
        }
        log('error', 'send_failed', { eventId, code, kind });
        await (kind === 'permanent' ? store.markFailed(claim, code) : store.release(claim, code));
        return kind === 'throttled' ? 'throttled' : 'retry';
      }

      // Accepted by SES. That is not proof of delivery to the inbox.
      log('info', 'email_accepted', { eventId, sesMessageId: result?.MessageId });
      try {
        if (!(await store.markSent(claim))) log('error', 'sent_not_recorded', { eventId, code: 'CLAIM_LOST' });
      } catch (error) {
        // The email is out: repeating the record would send it again, so it is acknowledged anyway.
        log('error', 'sent_not_recorded', { eventId, code: codeOf(error) });
      }
      return 'ok';
    }
  }

  return async function process(event, context) {
    const remainingMs = () => context?.getRemainingTimeInMillis?.() ?? Number.POSITIVE_INFINITY;
    const failed = [];
    let stopped = false;
    for (const record of event.Records ?? []) {
      let outcome = 'retry';
      if (!stopped && remainingMs() > RECORD_BUDGET_MS) {
        try {
          outcome = await handle(record, remainingMs);
        } catch (error) {
          log('error', 'record_failed', { sqsMessageId: record.messageId, code: codeOf(error) });
        }
      }
      if (outcome === 'throttled') stopped = true;
      if (outcome !== 'ok') failed.push({ itemIdentifier: record.messageId });
    }
    return { batchItemFailures: failed };
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
