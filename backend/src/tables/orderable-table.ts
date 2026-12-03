import type { Prisma } from '../generated/prisma/client.js';
import { hashOrderingToken, isCanonicalOrderingToken } from './ordering-token.js';
import type { OrderableTable } from './tables.types.js';

/**
 * INTERNAL resolver for F11 (no public endpoint in F06; human-approved 2026-12-02).
 *
 * TRANSACTION CONTRACT for F11 order creation (all in ONE interactive transaction):
 *   1. resolveOrderableTable(tx, token)  -> locks the table row FOR SHARE (first lock taken, always);
 *   2. read menu items / prices;
 *   3. insert the order and its items (the orders.table_id FK takes FOR KEY SHARE, compatible with FOR SHARE).
 * While the row is held FOR SHARE, a concurrent deactivation (UPDATE) or rotation (SELECT ... FOR UPDATE) waits,
 * so an order can never be created for a table that was deactivated, or with a token that was rotated, in the
 * meantime. Exactly one table row is locked per order, always first, which keeps the lock order consistent and
 * avoids deadlocks.
 *
 * Returns null (without querying) for a non-canonical token, and null for an unknown, rotated-away or inactive
 * table. Only a transaction client is accepted: passing the global client throws.
 */
export async function resolveOrderableTable(
  tx: Prisma.TransactionClient,
  token: unknown,
): Promise<OrderableTable | null> {
  // The global PrismaClient is assignable to TransactionClient at the type level, so check at runtime too.
  // Prisma 7 interactive-transaction clients hide $connect/$disconnect/$on/$use/$extends (but keep $transaction
  // for nested transactions), so the presence of $disconnect identifies the global client.
  const client: object = tx;
  if ('$disconnect' in client) {
    throw new Error('resolveOrderableTable must be called with an interactive transaction client.');
  }
  if (!isCanonicalOrderingToken(token)) return null;
  const tokenHash = hashOrderingToken(token);
  const rows = await tx.$queryRaw<OrderableTable[]>`
    SELECT id::text AS id, number, label
      FROM restaurant_tables
     WHERE ordering_token_hash = ${tokenHash} AND is_active
       FOR SHARE`;
  return rows[0] ?? null;
}
