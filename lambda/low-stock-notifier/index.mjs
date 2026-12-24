import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { readConfig } from './src/config.mjs';
import { createDedupStore } from './src/dedup-store.mjs';
import { createProcessor } from './src/processor.mjs';

/** One JSON line per event: ids and codes only, never addresses, names, quantities or message bodies. */
function log(level, event, fields) {
  console[level](JSON.stringify({ level, event, ...fields }));
}

const config = readConfig(process.env);

// Region and credentials come from the Lambda runtime (execution role). The SES client does not retry by itself: every
// repetition goes through the send slot and the claim.
export const handler = createProcessor({
  ses: new SESv2Client({ maxAttempts: 1 }),
  store: createDedupStore({ client: new DynamoDBClient({ maxAttempts: 2 }), tableName: config.tableName }),
  config,
  log,
});
