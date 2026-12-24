/**
 * Strict validation of the SQS message contract, schemaVersion 1. The producer is
 * backend/src/notifications/stock-email-message.ts: change both together.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DECIMAL = /^(?:0|[1-9]\d{0,11})\.\d{3}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const EMAIL = /^[^\s@<>"(),:;\\[\]]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const UNITS = ['G', 'ML', 'PCS'];

/** The message can never become valid: it must reach the dead-letter queue, not SES. */
export class InvalidMessageError extends Error {
  constructor(field) {
    super(`Invalid message field: ${field}`);
    this.name = 'InvalidMessageError';
    this.field = field;
  }
}

export const isPlainEmail = (value) => typeof value === 'string' && value.length <= 254 && EMAIL.test(value);

/** "12.500" -> 12500n, exact. */
export const toThousandths = (decimal) => BigInt(decimal.replace('.', ''));

function object(value, keys, field) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new InvalidMessageError(field);
  const found = Object.keys(value);
  if (found.length !== keys.length || !keys.every((key) => Object.hasOwn(value, key)))
    throw new InvalidMessageError(field);
  return value;
}
function check(valid, field) {
  if (!valid) throw new InvalidMessageError(field);
}
const isDate = (value) => typeof value === 'string' && ISO.test(value) && !Number.isNaN(Date.parse(value));

export function parseMessage(body) {
  let raw;
  try {
    raw = JSON.parse(body);
  } catch {
    throw new InvalidMessageError('body');
  }
  const m = object(
    raw,
    ['schemaVersion', 'eventId', 'eventType', 'occurredAt', 'expiresAt', 'recipient', 'ingredient'],
    'body',
  );
  check(m.schemaVersion === 1, 'schemaVersion');
  check(typeof m.eventId === 'string' && UUID.test(m.eventId), 'eventId');
  check(m.eventType === 'inventory.low_stock' || m.eventType === 'inventory.out_of_stock', 'eventType');
  check(isDate(m.occurredAt), 'occurredAt');
  check(isDate(m.expiresAt), 'expiresAt');
  check(isPlainEmail(object(m.recipient, ['email'], 'recipient').email), 'recipient.email');

  const i = object(m.ingredient, ['name', 'unit', 'stockQuantity', 'minimumStock', 'snapshotAt'], 'ingredient');
  // Control characters (including line breaks) never reach a subject line or a template.
  check(
    typeof i.name === 'string' && i.name.trim() !== '' && i.name.length <= 200 && !/\p{Cc}/u.test(i.name),
    'ingredient.name',
  );
  check(UNITS.includes(i.unit), 'ingredient.unit');
  check(typeof i.stockQuantity === 'string' && DECIMAL.test(i.stockQuantity), 'ingredient.stockQuantity');
  check(typeof i.minimumStock === 'string' && DECIMAL.test(i.minimumStock), 'ingredient.minimumStock');
  check(isDate(i.snapshotAt), 'ingredient.snapshotAt');

  // The type must agree with the numbers, so an email can never contradict itself.
  const stock = toThousandths(i.stockQuantity);
  const consistent =
    m.eventType === 'inventory.out_of_stock' ? stock === 0n : stock > 0n && stock < toThousandths(i.minimumStock);
  check(consistent, 'eventType');
  return m;
}
