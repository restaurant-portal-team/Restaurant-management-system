import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { readConfig } from '../src/config.mjs';
import { createDedupStore, FAILURE_HOLD_MS, LEASE_MS, RETENTION_SECONDS } from '../src/dedup-store.mjs';
import { escapeHtml, formatQuantity, renderEmail } from '../src/email-template.mjs';
import { classify, createProcessor } from '../src/processor.mjs';
import { parseMessage } from '../src/validation.mjs';

const T0 = Date.parse('2026-12-24T10:03:00.000Z');
const EMAIL = 'owner@example.com';
const eventId = (n) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const sample = JSON.parse(readFileSync(new URL('../events/sample-event.json', import.meta.url), 'utf8'));
const base = JSON.parse(sample.Records[0].body);
const message = (over = {}, ingredient = {}) => ({
  ...base,
  ...over,
  ingredient: { ...base.ingredient, ...ingredient },
});
const record = (n, body = message({ eventId: eventId(n) })) => ({ messageId: `m${n}`, body: JSON.stringify(body) });
const awsError = (name, httpStatusCode) =>
  Object.assign(new Error(`${name} for ${EMAIL}`), { name, $metadata: { httpStatusCode } });

/** In-memory DynamoDB for the four UpdateItem shapes of the store, with their conditions. */
function fakeDynamo(clock) {
  const items = new Map();
  const fail = [];
  const slots = [];
  const refuse = (item) => {
    throw Object.assign(new Error('no'), {
      name: 'ConditionalCheckFailedException',
      Item: item && structuredClone(item),
    });
  };
  return {
    items,
    fail,
    slots,
    send: async ({ input }) => {
      await Promise.resolve();
      const error = fail.shift();
      if (error) throw error;
      const key = input.Key.eventId.S;
      const item = items.get(key);
      const v = input.ExpressionAttributeValues;
      if (input.ConditionExpression.includes('nextAt')) {
        if (item && Number(item.nextAt.N) > Number(v[':now'].N)) refuse(item);
        slots.push(clock.now);
        items.set(key, { eventId: { S: key }, nextAt: v[':next'], expiresAt: v[':ttl'] });
      } else if (input.ConditionExpression.startsWith('attribute_not_exists')) {
        if (item && (item.status.S === 'SENT' || Number(item.leaseUntil.N) > clock.now)) refuse(item);
        items.set(key, {
          ...item,
          eventId: { S: key },
          status: v[':processing'],
          claimToken: v[':token'],
          leaseUntil: v[':lease'],
          expiresAt: v[':ttl'],
        });
      } else {
        if (!item || item.claimToken.S !== v[':token'].S || item.status.S !== 'PROCESSING') refuse(item);
        items.set(key, {
          ...item,
          status: v[':status'],
          leaseUntil: v[':lease'],
          outcome: v[':code'],
          expiresAt: v[':ttl'],
        });
      }
      return {};
    },
  };
}

function setup({ minIntervalMs = 0 } = {}) {
  const clock = { now: T0 };
  const now = () => clock.now;
  const dynamo = fakeDynamo(clock);
  const sent = [];
  const answers = [];
  const ses = {
    send: async ({ input }) => {
      sent.push({ at: clock.now, input });
      await Promise.resolve();
      const answer = answers.shift();
      if (typeof answer === 'function') return answer();
      if (answer) throw answer;
      return { MessageId: `ses-${sent.length}` };
    },
  };
  const logs = [];
  const create = () =>
    createProcessor({
      ses,
      store: createDedupStore({ client: dynamo, tableName: 't', now }),
      config: { fromEmail: 'alerts@example.com', timeZone: 'UTC', minIntervalMs },
      log: (level, event, fields) => logs.push({ level, event, ...fields }),
      now,
      sleep: (ms) => {
        clock.now += ms;
        return Promise.resolve();
      },
      random: () => 0,
    });
  const process = create();
  const run = async (records, context) =>
    (await process({ Records: records }, context)).batchItemFailures.map((f) => f.itemIdentifier);
  const status = (n) => dynamo.items.get(eventId(n))?.status.S;
  return { clock, dynamo, sent, answers, logs, run, create, status, events: () => logs.map((l) => l.event) };
}

describe('message validation', () => {
  const parse = (value) => parseMessage(typeof value === 'string' ? value : JSON.stringify(value));

  it('accepts the documented sample', () => assert.deepEqual(parse(base), base));

  const { recipient, ...noRecipient } = base;
  const bad = {
    'not JSON': '{',
    null: 'null',
    'an array': '[]',
    'another version': message({ schemaVersion: 2 }),
    'an unknown field': message({ extra: 1 }),
    'an unknown ingredient field': message({}, { cost: '1' }),
    'a missing field': noRecipient,
    'a bad id': message({ eventId: 'x' }),
    'a bad type': message({ eventType: 'security.alert' }),
    'a bad date': message({ expiresAt: 'tomorrow' }),
    'an impossible date': message({ occurredAt: '2026-13-40T10:00:00.000Z' }),
    'a number quantity': message({}, { stockQuantity: 98.5 }),
    'a rounded quantity': message({}, { stockQuantity: '98.5' }),
    'a negative quantity': message({}, { stockQuantity: '-1.000' }),
    'a bad unit': message({}, { unit: 'KG' }),
    'a line break in the name': message({}, { name: 'Flour\r\nBcc: x@y.zz' }),
    'an empty name': message({}, { name: ' ' }),
    'two recipients': message({ recipient: { email: `${EMAIL},x@example.com` } }),
    'a display name': message({ recipient: { email: `X <${EMAIL}>` } }),
    'LOW with stock 0': message({}, { stockQuantity: '0.000' }),
    'LOW with stock at the minimum': message({}, { stockQuantity: '1000.000' }),
    'OUT with stock left': message({ eventType: 'inventory.out_of_stock' }),
  };
  for (const [name, value] of Object.entries(bad)) {
    it(`rejects ${name}`, () => assert.throws(() => parse(value), { name: 'InvalidMessageError' }));
  }
});

describe('email template', () => {
  it('states type, exact amounts and snapshot time', () => {
    const mail = renderEmail(message({}, { stockQuantity: '1500.500', minimumStock: '2000.000' }), 'Asia/Karachi');
    assert.equal(mail.subject, 'Low stock: Flour');
    for (const text of ['Flour is running low', '1,500.5 g', '2,000 g', '15:02 (Asia/Karachi)', 'may have changed']) {
      assert.ok(mail.text.includes(text), text);
      assert.ok(mail.html.includes(text), text);
    }
    const out = renderEmail(message({ eventType: 'inventory.out_of_stock' }, { stockQuantity: '0.000' }), 'UTC');
    assert.equal(out.subject, 'Out of stock: Flour');
    assert.ok(out.text.includes('Stock: 0 g'));
  });

  it('escapes HTML in names', () => {
    const { html } = renderEmail(message({}, { name: `<img src=x onerror="a('b')">&` }), 'UTC');
    assert.ok(!html.includes('<img'));
    assert.equal(escapeHtml(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;');
    assert.equal(formatQuantity('1000000.000', 'PCS'), '1,000,000 pcs');
  });
});

describe('configuration', () => {
  const env = { DEDUP_TABLE_NAME: 'dedup', SES_FROM_EMAIL: 'alerts@example.com' };
  it('has sandbox-safe defaults', () =>
    assert.deepEqual(readConfig(env), {
      tableName: 'dedup',
      fromEmail: 'alerts@example.com',
      minIntervalMs: 1100,
      timeZone: 'UTC',
    }));
  it('names bad settings without their values', () => {
    const bad = {
      DEDUP_TABLE_NAME: '',
      SES_FROM_EMAIL: 'secret value',
      SES_MIN_INTERVAL_MS: '-1',
      EMAIL_TIME_ZONE: 'Mars/Base',
    };
    assert.throws(
      () => readConfig(bad),
      (e) =>
        /DEDUP_TABLE_NAME, SES_FROM_EMAIL, SES_MIN_INTERVAL_MS, EMAIL_TIME_ZONE/.test(e.message) &&
        !/secret|Mars/.test(e.message),
    );
  });
});

describe('processing', () => {
  it('sends one plain email to the recipient and records it', async () => {
    const t = setup();
    assert.deepEqual(await t.run([record(1)]), []);
    const { input } = t.sent[0];
    assert.deepEqual(input.Destination, { ToAddresses: [EMAIL] });
    assert.equal(input.FromEmailAddress, 'alerts@example.com');
    assert.equal(input.Content.Simple.Subject.Data, 'Low stock: Flour');
    assert.equal(t.status(1), 'SENT');
    const { N } = t.dynamo.items.get(eventId(1)).expiresAt;
    assert.equal(Number(N), T0 / 1000 + RETENTION_SECONDS); // seconds, not milliseconds
  });

  it('skips a duplicate delivery', async () => {
    const t = setup();
    await t.run([record(1)]);
    assert.deepEqual(await t.run([record(1), record(1)]), []);
    assert.equal(t.sent.length, 1);
    assert.ok(t.events().includes('duplicate_skipped'));
  });

  it('two concurrent invocations send once; the loser keeps its message', async () => {
    const t = setup();
    const [a, b] = await Promise.all([t.create(), t.create()].map((p) => p({ Records: [record(1)] })));
    assert.equal(t.sent.length, 1);
    assert.equal(a.batchItemFailures.length + b.batchItemFailures.length, 1);
    assert.deepEqual(await t.run([record(1)]), []);
    assert.equal(t.sent.length, 1);
  });

  it('takes over a crashed claim after its lease, and the old claim can no longer change anything', async () => {
    const t = setup();
    const store = createDedupStore({ client: t.dynamo, tableName: 't', now: () => t.clock.now });
    const { claim } = await store.claim(eventId(1));
    assert.deepEqual(await t.run([record(1)]), ['m1']);
    t.clock.now += LEASE_MS;
    assert.deepEqual(await t.run([record(1)]), []);
    assert.equal(await store.release(claim, 'X'), false);
    assert.equal(await store.markFailed(claim, 'X'), false);
    assert.equal(t.status(1), 'SENT');
  });

  it('reports only the failed records of a batch', async () => {
    const t = setup();
    const bad = { messageId: 'bad', body: '{}' };
    t.answers.push(null, awsError('InternalFailure', 500));
    assert.deepEqual(await t.run([record(1), bad, record(2), record(3)]), ['bad', 'm2']);
    assert.deepEqual([1, 2, 3].map(t.status), ['SENT', 'RETRYABLE', 'SENT']);
    assert.deepEqual(await t.run([record(2)]), []); // immediately claimable again
  });

  it('acknowledges an expired message without claiming or sending', async () => {
    const t = setup();
    const old = message({ eventId: eventId(1), expiresAt: new Date(T0).toISOString() });
    assert.deepEqual(await t.run([record(1, old)]), []);
    assert.equal(t.sent.length, 0);
    assert.equal(t.dynamo.items.size, 0);
  });

  it('calls SES once for a permanent failure until the hold ends, so the record reaches the DLQ', async () => {
    const t = setup();
    t.answers.push(awsError('MessageRejected', 400));
    for (let receive = 0; receive < 5; receive += 1) {
      assert.deepEqual(await t.run([record(1)]), ['m1']);
      t.clock.now += 360_000;
    }
    assert.equal(t.sent.length, 1);
    assert.equal(t.status(1), 'FAILED');
    t.clock.now = T0 + FAILURE_HOLD_MS + 1; // redrive after the cause was fixed
    assert.deepEqual(await t.run([record(1)]), []);
    assert.equal(t.sent.length, 2);
  });

  it('backs off when throttled and then succeeds', async () => {
    const t = setup();
    t.answers.push(awsError('TooManyRequestsException', 429), awsError('TooManyRequestsException', 429));
    assert.deepEqual(await t.run([record(1)]), []);
    assert.deepEqual(
      t.sent.map((s) => s.at - T0),
      [0, 500, 1500],
    );
  });

  it('stops the batch when throttling continues', async () => {
    const t = setup();
    t.answers.push(...Array.from({ length: 3 }, () => awsError('TooManyRequestsException', 429)));
    assert.deepEqual(await t.run([record(1), record(2), record(3)]), ['m1', 'm2', 'm3']);
    assert.equal(t.sent.length, 3);
    assert.equal(t.status(1), 'RETRYABLE');
    assert.equal(t.status(2), undefined);
  });

  it('keeps the interval between emails, also across concurrent invocations', async () => {
    const t = setup({ minIntervalMs: 1100 });
    await t.run([record(1), record(2), record(3)]);
    await Promise.all([t.create(), t.create()].map((p, n) => p({ Records: [record(10 + n)] })));
    assert.equal(t.sent.length, 5);
    // Slots are granted by DynamoDB; the shared fake clock makes the send times themselves meaningless here.
    const { slots } = t.dynamo;
    assert.equal(slots.length, 5);
    for (let n = 1; n < slots.length; n += 1) assert.ok(slots[n] - slots[n - 1] >= 1100);
  });

  it('acknowledges after SES accepted the email even if recording fails', async () => {
    const t = setup();
    t.answers.push(() => {
      t.dynamo.fail.push(awsError('ProvisionedThroughputExceededException', 400));
      return { MessageId: 'x' };
    });
    assert.deepEqual(await t.run([record(1)]), []);
    assert.ok(t.logs.some((l) => l.event === 'sent_not_recorded' && l.level === 'error'));
    // Documented limit: until the lease ends the event is busy, afterwards a redelivery would send again.
    assert.equal(t.status(1), 'PROCESSING');
  });

  it('does not send when DynamoDB is unavailable, and continues with the next record', async () => {
    const t = setup();
    t.dynamo.fail.push(awsError('InternalServerError', 500));
    assert.deepEqual(await t.run([record(1), record(2)]), ['m1']);
    assert.equal(t.sent.length, 1);
  });

  it('a DynamoDB error while waiting for a slot is not treated as an SES refusal', async () => {
    const t = setup({ minIntervalMs: 1100 });
    const { send } = t.dynamo;
    let calls = 0;
    t.dynamo.send = (command) => {
      calls += 1;
      return calls === 2 ? Promise.reject(awsError('ThrottlingException', 400)) : send(command);
    };
    assert.deepEqual(await t.run([record(1)]), ['m1']);
    assert.equal(t.sent.length, 0);
    t.clock.now += 360_000;
    assert.deepEqual(await t.run([record(1)]), []);
  });

  it('does not start records it cannot finish before the function timeout', async () => {
    const t = setup();
    let left = 50_000;
    const context = { getRemainingTimeInMillis: () => (left -= 15_000) };
    assert.deepEqual(await t.run([record(1), record(2)], context), ['m2']);
    assert.equal(t.sent.length, 1);
  });

  it('never logs addresses, names, quantities or AWS messages', async () => {
    const t = setup();
    t.answers.push(awsError('MessageRejected', 400), Object.assign(new Error(EMAIL), { name: `bad ${EMAIL}` }));
    await t.run([record(1), record(2), record(3), { messageId: 'bad', body: `{"email":"${EMAIL}"}` }]);
    assert.ok(t.logs.length >= 4);
    assert.doesNotMatch(JSON.stringify(t.logs), /@|Flour|98\.5/);
  });
});

describe('failure classification', () => {
  const cases = [
    [awsError('TooManyRequestsException', 429), 'throttled'],
    [awsError('ThrottlingException', 400), 'throttled'],
    [awsError('MessageRejected', 400), 'permanent'],
    [awsError('MailFromDomainNotVerifiedException', 400), 'permanent'],
    [awsError('AccessDeniedException', 403), 'permanent'],
    [awsError('InternalFailure', 500), 'retryable'],
    [Object.assign(new Error('x'), { name: 'TimeoutError' }), 'retryable'],
    [undefined, 'retryable'],
  ];
  for (const [error, expected] of cases) {
    it(`${error?.name ?? 'unknown'} is ${expected}`, () => assert.equal(classify(error), expected));
  }
});
