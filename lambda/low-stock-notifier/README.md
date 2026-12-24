# low-stock-notifier (F17-B)

Sends one business email to the restaurant owner when an ingredient becomes low or runs out.

```
stock change + alert + outbox event (one PostgreSQL transaction)
  -> NestJS outbox relay -> SQS standard queue -> this Lambda -> Amazon SES -> owner
                                    |                 |
                                    +-> DLQ           +-> DynamoDB (deduplication, send rate)
```

This is a business notification only. It is not connected to security auditing, monitoring or n8n alerting.

**Status:** code and mocked tests only. Nothing is deployed and no AWS service was ever called. All infrastructure is created by the human developer in `terraform/`; the lists below are requirements, not configuration.

## Files

| File | Purpose |
|---|---|
| `index.mjs` | Handler `index.handler`: reads the environment and creates the AWS clients |
| `src/validation.mjs` | Strict message contract, version 1 (producer: `backend/src/notifications/stock-email-message.ts`) |
| `src/dedup-store.mjs` | Claims, results and the shared send slot in DynamoDB |
| `src/email-template.mjs` | Text and escaped HTML |
| `src/processor.mjs` | Batch handling, failure classes, throttling |

Test (no AWS account needed):

```powershell
npm ci --ignore-scripts
npm test
```

Deployment package: `index.mjs`, `src/`, `package.json` and production `node_modules` (`npm ci --omit=dev --ignore-scripts`).

## Message, version 1

See `events/sample-event.json`. Unknown or missing fields, another version, numbers instead of decimal strings, more than one recipient, or a type that disagrees with the stock (`out_of_stock` needs stock 0, `low_stock` needs 0 < stock < minimum) are rejected.

The message contains the owner's address as it was when the message was published. The address is not stored in the outbox table, in DynamoDB or in logs, but it stays in SQS (and the DLQ) until the message is deleted or expires.

## States of an event in DynamoDB

| Status | Meaning | Next |
|---|---|---|
| (no item) | never seen | claim -> PROCESSING |
| PROCESSING | claimed for 90 s with a random token | SENT, RETRYABLE or FAILED (token required); a new claim after 90 s |
| SENT | SES accepted the email | final; repeated messages are deleted |
| RETRYABLE | temporary error | claimable at once, normally at the next SQS delivery |
| FAILED | SES refused the request | claimable after 30 minutes; meanwhile SQS moves the message to the DLQ without calling SES again |

## What happens when

| Case | Result |
|---|---|
| Invalid message | reported as failed, reaches the DLQ, SES never called |
| Message older than 24 h | logged `message_expired`, deleted, no email |
| SES throttling | up to two retries with backoff, then the rest of the batch goes back to the queue |
| SES 5xx, network error, timeout | retried at the next delivery |
| SES 4xx (unverified address, missing permission, paused account) | one attempt, then DLQ. Fix the cause, then redrive |
| DynamoDB unavailable | no email, retried |
| Email accepted but the result cannot be stored | logged `sent_not_recorded`, message deleted (a repeat would send twice) |

**Not exactly once.** If the function stops, or the connection times out, after SES accepted the email and before the result is stored, the next delivery sends a second email. SES has no idempotency key, so this cannot be excluded.

**Accepted is not delivered.** `email_accepted` means SES took the email. Bounces and spam filtering happen later; use SES event publishing if they must be tracked.

## AWS resources (human-owned)

| Resource | Requirement |
|---|---|
| SQS queue | standard; retention 4 days; visibility timeout 360 s; server-side encryption; queue policy denies requests without TLS (`aws:SecureTransport`) |
| Dead-letter queue | standard; retention 14 days; encryption and TLS as above; `maxReceiveCount` 5 |
| Lambda | `nodejs24.x`, handler `index.handler`, timeout 60 s, 256 MB |
| Event source mapping | batch size 5; `ReportBatchItemFailures` **required**; maximum concurrency 2 |
| DynamoDB table | on-demand; partition key `eventId` (string), no sort key; TTL attribute `expiresAt` (epoch seconds); encryption at rest |
| SES | verified sender address in the same region. In the sandbox the owner's address must be verified too |
| CloudWatch | log group with a retention period; alarms below |

The numbers depend on each other: claim (90 s) > function timeout (60 s); visibility timeout (360 s) = 6 x function timeout; DynamoDB retention (30 days) > queue (4) + DLQ (14) + redrive time. Expiry never depends on DynamoDB deleting items on time.

A message is only useful for 24 hours after publication, so a later DLQ redrive deletes it without an email. The in-app alert is unaffected.

SES sandbox limits: 200 emails per 24 hours, 1 per second, verified recipients only. `SES_MIN_INTERVAL_MS=1100` keeps the rate across all concurrent invocations with a slot in DynamoDB; Lambda concurrency alone would not.

### Permissions (least privilege)

Backend workload role: `sqs:SendMessage` on the queue ARN. Nothing else.

Lambda execution role:

- `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:GetQueueAttributes` on the queue ARN
- `dynamodb:UpdateItem` on the table ARN
- `ses:SendEmail` on the sender identity ARN, with condition `ses:FromAddress` = the sender. This permission is separate from the sandbox rule that recipients must be verified. In the sandbox AWS may also check the recipient's identity ARN; confirm at Gate 5 and add only that ARN if the call is denied.
- `logs:CreateLogStream`, `logs:PutLogEvents` on its log group

With a customer managed KMS key, add `kms:GenerateDataKey` and `kms:Decrypt` for the backend and `kms:Decrypt` for the Lambda (queue key), and the table key permissions if the table uses one.

### Alarms

- DLQ `ApproximateNumberOfMessagesVisible` > 0
- Queue `ApproximateAgeOfOldestMessage` > 30 minutes
- Lambda `Errors` and `Throttles` > 0
- Log metric filters on `sent_not_recorded` and `send_failed`
- Backend log lines `stock_email_publish_failed` and `stock_email_failed_permanently`

### Backend credentials

The backend uses the AWS SDK default provider chain and stores no keys. Credentials issued by Vault do **not** appear in that chain by themselves: something must put them where the SDK looks (a credentials file or `credential_process`, renewed before they expire). On EKS prefer a workload identity (Pod Identity or IRSA), which the chain supports directly.

## Gate 5 test order (needs separate approval)

1. Infrastructure exists; sender and owner addresses are verified.
2. Set the Lambda environment variables (`.env.example`).
3. Start the backend with `STOCK_EMAIL_ENABLED=true`, the queue URL, the region and short-lived credentials.
4. Make one test ingredient low; after two minutes expect `stock_email_queued`, `email_accepted` and one email.
5. Send the same message again: expect `duplicate_skipped` and no email.
6. Use an unverified recipient: expect one `send_failed` and, after five deliveries, a message in the DLQ.
