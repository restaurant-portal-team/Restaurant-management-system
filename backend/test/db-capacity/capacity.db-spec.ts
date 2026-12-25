/**
 * Maintenance Phase 5 (B1, Option A, human-approved 2026-12-25): the F06, F07 and F09 capacity scenarios, moved
 * unchanged out of the normal isolated suite because the runtime role can no longer DELETE the rows they create.
 *
 * Run ONLY through `npm run test:db:capacity` (separate Vitest config) AFTER the normal isolated suite, i.e. via
 * `npm run test:db:isolated:all` = `npm run test:db:isolated && npm run test:db:capacity` - an explicit sequence, not
 * file-name order. The scenarios fill restaurant_tables to 200, ingredients to 1000 and menu_categories to 50 (limits
 * that count inactive and archived rows) and LEAVE them there: restaurant_test must be refreshed with the guarded,
 * separately approved owner procedure (docs/implementation-plan.txt, MAINTENANCE PHASE 5) before the next run.
 *
 * Data safety: restaurant_app @ restaurant_test only (connectIsolated); run prefix zz-cap-<8 hex>; table numbers
 * 6000-6999 only (disjoint from F06's 9000-9999); no DELETE, no elevated privilege; each scenario refuses to start
 * when the database lacks the capacity it needs (refresh required) instead of failing on a later assertion.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { ConflictException, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import type { AppConfig } from '../../src/config/env.validation.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { IngredientsService } from '../../src/ingredients/ingredients.service.js';
import { MAX_INGREDIENTS } from '../../src/ingredients/ingredients.types.js';
import { MenuService } from '../../src/menu/menu.service.js';
import { MAX_CATEGORIES } from '../../src/menu/menu.types.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { TablesService } from '../../src/tables/tables.service.js';
import { MAX_TABLES } from '../../src/tables/tables.types.js';
import { connectIsolated } from '../db-isolated/isolated-db.ts';

const RUN = `zz-cap-${randomBytes(4).toString('hex')}`;
const RANGE_START = 6000;
const RANGE_END = 6999;
const FILL_CHUNK = 250;
const REFRESH = 'restaurant_test must be refreshed (Maintenance Phase 5 procedure) before the capacity suite runs again';
const config = { get: () => 'http://localhost:5173' } as unknown as ConfigService<AppConfig, true>;

const statusOf = (results: PromiseSettledResult<unknown>[]) => ({
  ok: results.filter((r) => r.status === 'fulfilled').length,
  conflicts: results.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictException).length,
});

describe('Capacity limits under concurrency (restaurant_app @ restaurant_test, retained rows)', () => {
  let prisma: PrismaClient;
  let owner: AuthenticatedStaff;

  beforeAll(async () => {
    prisma = await connectIsolated();
    const user = await prisma.user.findFirst({ select: { id: true, fullName: true }, orderBy: { createdAt: 'asc' } });
    if (!user) throw new Error('Refusing to run: restaurant_test has no user to use as actor.');
    owner = { id: user.id, fullName: user.fullName, email: 'cap@example.test', role: 'OWNER', sessionId: 'n/a' };
  }, 60_000);

  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  // Moved from F06 (test/db-isolated/f06-tables-concurrency.db-spec.ts), assertions unchanged.
  it('the 200-table limit (inactive tables included) holds under concurrent creation', async () => {
    const tables = new TablesService(prisma as unknown as PrismaService, config);
    const inRange = await prisma.restaurantTable.count({ where: { number: { gte: RANGE_START, lte: RANGE_END } } });
    if (inRange > 0) throw new Error(`Refusing to run: tables numbered ${RANGE_START}-${RANGE_END} exist; ${REFRESH}.`);
    const total = await prisma.restaurantTable.count();
    const free = MAX_TABLES - total;
    const room = 3;
    if (free < room + 1) throw new Error(`Refusing to run: only ${String(free)} free table slots; ${REFRESH}.`);
    let nextNumber = RANGE_START;
    for (let i = 0; i < free - room; i += 1) {
      const { table } = await tables.create({ number: nextNumber, label: null }, owner);
      nextNumber += 1;
      if (i % 2 === 0) await tables.update(table.id, { isActive: false }, owner);
    }
    const start = nextNumber;
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => tables.create({ number: start + i }, owner)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(room);
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictException)).toHaveLength(
      12 - room,
    );
    expect(await prisma.restaurantTable.count()).toBe(MAX_TABLES);
  }, 180_000);

  // Moved from F07 (test/db-isolated/f07-ingredients.db-spec.ts), assertions unchanged.
  it('the 1000-ingredient limit (archived included) holds under concurrent creation', async () => {
    const service = new IngredientsService(prisma as unknown as PrismaService);
    const room = 3;
    const toCreate = MAX_INGREDIENTS - (await prisma.ingredient.count()) - room;
    if (toCreate <= 0) throw new Error(`Refusing to run: no ingredient capacity left; ${REFRESH}.`);
    expect(toCreate).toBeGreaterThan(0);
    // Fill fixtures only bring the table to MAX - 3 (they are not what is under test): HEALTHY rows (stock 1 > 0 and
    // >= minimum 0) without a movement, so no alert can exist. Every second one is archived, so the service's count
    // must include archived rows for the burst below to stop at 3. They are retained (DELETE revoked since MP5).
    const fillIds: string[] = [];
    const fill = Array.from({ length: toCreate }, (_, i) => {
      const name = `${RUN} fill ${String(i)}`;
      const id = randomUUID();
      fillIds.push(id);
      return { id, name, nameKey: name, unit: 'PCS' as const, stockQuantity: '1', minimumStock: '0', isArchived: i % 2 === 0 };
    });
    for (let i = 0; i < fill.length; i += FILL_CHUNK) {
      const chunk = fill.slice(i, i + FILL_CHUNK);
      expect((await prisma.ingredient.createMany({ data: chunk })).count).toBe(chunk.length);
    }
    expect(await prisma.ingredient.count({ where: { id: { in: fillIds }, isArchived: true } })).toBe(
      Math.ceil(toCreate / 2),
    );
    expect(await prisma.stockAlert.count({ where: { ingredientId: { in: fillIds } } })).toBe(0);
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        service.create({ name: `${RUN} burst ${String(i)}`, unit: 'G', minimumStock: '0' }, owner),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(room);
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof ConflictException)).toHaveLength(
      10 - room,
    );
    expect(await prisma.ingredient.count()).toBe(MAX_INGREDIENTS);
  }, 300_000);

  // Moved from F09 (test/db-isolated/f09-menu.db-spec.ts), assertions unchanged.
  it('the 50-category limit holds under 5 concurrent creates', async () => {
    const service = new MenuService(prisma as unknown as PrismaService);
    const existing = await prisma.menuCategory.count();
    const fillers = MAX_CATEGORIES - 2 - existing;
    if (fillers < 0) throw new Error(`Refusing to run: fewer than 2 free category slots; ${REFRESH}.`);
    for (let i = 0; i < fillers; i += 1) {
      await prisma.menuCategory.create({ data: { name: `${RUN} filler ${i}`, nameKey: `${RUN} filler ${i}` } });
    }
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => service.createCategory({ name: `${RUN} limit ${i}` }, owner)),
    );
    expect(statusOf(results)).toEqual({ ok: 2, conflicts: 3 });
    expect(await prisma.menuCategory.count()).toBe(MAX_CATEGORIES);
    // Retained (DELETE revoked since MP5): inactive, still counted towards the limit.
    await prisma.menuCategory.updateMany({ where: { name: { startsWith: `${RUN} ` } }, data: { isActive: false } });
  }, 120_000);
});
