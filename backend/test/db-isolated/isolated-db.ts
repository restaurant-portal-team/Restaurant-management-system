/**
 * Isolated test database for F05 concurrency tests (human approval 2026-11-26, section 7).
 *
 * SAFETY:
 * - Connects as the runtime role restaurant_app, using the DATABASE_URL credentials from backend/.env with
 *   the database name replaced by restaurant_test (read into memory; never printed).
 * - Refuses to run unless current_user = restaurant_app AND current_database() = restaurant_test, so these
 *   tests can never write to restaurant_dev or any other database.
 * - The tests COMMIT their own throw-away rows (unique example.test emails). The runtime role cannot DELETE
 *   users or tokens (S6), so rows accumulate; the human may recreate restaurant_test at any time.
 *
 * Fixture lifecycle helpers (F17 integration, Gate 3, 2026-12-24): capacity preflight, cleanup steps that keep running
 * after an independent failure but never run a destructive step whose prerequisite failed, ownership checks before any
 * cleanup mutation, archiving through IngredientsService (so F17 alerts are resolved by the real workflow) and checks
 * that no open alert remains. They never widen privileges: append-only rows stay, they are only archived.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import type { AuthenticatedStaff } from '../../src/auth/auth.types.js';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import { UpdateIngredientDto } from '../../src/ingredients/dto/ingredients.dto.js';
import type { IngredientsService } from '../../src/ingredients/ingredients.service.js';
import { MAX_INGREDIENTS } from '../../src/ingredients/ingredients.types.js';
import { utcPoolConfig } from '../../src/prisma/utc-session.js';
import { runtimeUrl } from '../db/db-helpers.ts';

export const ISOLATED_DATABASE = 'restaurant_test';

export function isolatedUrl(): string {
  const url = new URL(runtimeUrl());
  url.pathname = `/${ISOLATED_DATABASE}`;
  return url.toString();
}

export async function connectIsolated(): Promise<PrismaClient> {
  const prisma = new PrismaClient({
    adapter: new PrismaPg(
      utcPoolConfig(isolatedUrl(), {
        application_name: 'f05-isolated-concurrency',
        max: 12,
        connectionTimeoutMillis: 5_000,
      }),
    ),
  });
  let who: { role: string; db: string }[];
  try {
    who = await prisma.$queryRaw<
      { role: string; db: string }[]
    >`SELECT current_user::text AS role, current_database() AS db`;
  } catch {
    await prisma.$disconnect();
    // Never echo the driver error: it may contain connection details.
    throw new Error(
      `Cannot connect to ${ISOLATED_DATABASE} as restaurant_app. Was the test database created (F05 human gate)?`,
    );
  }
  if (who[0]?.role !== 'restaurant_app' || who[0].db !== ISOLATED_DATABASE) {
    await prisma.$disconnect();
    throw new Error(`Refusing to run: not connected as restaurant_app to ${ISOLATED_DATABASE}`);
  }
  return prisma;
}

/** Refuses to start a suite that needs `needed` more ingredients than the service limit leaves room for. */
export async function assertIngredientCapacity(prisma: PrismaClient, needed: number, suite: string): Promise<void> {
  const total = await prisma.ingredient.count();
  if (total + needed > MAX_INGREDIENTS) {
    throw new Error(
      `Refusing to run ${suite}: ${ISOLATED_DATABASE} holds ${String(total)} ingredients and this suite needs ` +
        `${String(needed)} more below the ${String(MAX_INGREDIENTS)}-ingredient limit. Use the separately approved ` +
        `${ISOLATED_DATABASE} recovery procedure first.`,
    );
  }
}

export interface CleanupStep {
  name: string;
  /** Earlier steps this one depends on: if any of them failed or was skipped, this step is skipped (and reported). */
  after?: readonly string[];
  run: () => Promise<void>;
}

/**
 * Runs every cleanup step, also after an independent step failed, skips steps whose prerequisites failed, ALWAYS
 * disconnects the client (when one was initialised) and finally throws one AggregateError with every failure, so no
 * cleanup error is swallowed.
 */
export async function runCleanup(
  suite: string,
  client: { $disconnect: () => Promise<void> } | undefined,
  steps: readonly CleanupStep[],
): Promise<void> {
  const errors: Error[] = [];
  const failed = new Set<string>();
  const seen = new Set<string>();
  try {
    for (const step of steps) {
      const unknown = (step.after ?? []).filter((name) => !seen.has(name));
      if (unknown.length > 0) throw new Error(`${suite} cleanup: step "${step.name}" depends on unknown steps`);
      seen.add(step.name);
      const blocked = (step.after ?? []).filter((name) => failed.has(name));
      if (blocked.length > 0) {
        failed.add(step.name);
        errors.push(new Error(`${suite} cleanup: skipped "${step.name}" because "${blocked.join('", "')}" failed`));
        continue;
      }
      try {
        await step.run();
      } catch (error: unknown) {
        failed.add(step.name);
        errors.push(new Error(`${suite} cleanup step "${step.name}" failed`, { cause: error }));
      }
    }
  } catch (error: unknown) {
    errors.push(error instanceof Error ? error : new Error(`${suite} cleanup failed`));
  } finally {
    if (client !== undefined) {
      try {
        await client.$disconnect();
      } catch (error: unknown) {
        errors.push(new Error(`${suite} cleanup: disconnect failed`, { cause: error }));
      }
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, `${suite} cleanup failed: ${errors.map((e) => e.message).join('; ')}`);
  }
}

export interface OwnedIngredient {
  id: string;
  isArchived: boolean;
  /** No movement, alert, recipe link or order requirement references it (reported; rows are retained since MP5). */
  dependencyFree: boolean;
}

/**
 * Reads the tracked ingredient ids and refuses (before any mutation) if one of them is not named with this run's
 * prefix. Ids that do not exist (for example a failed insert) are simply absent from the result.
 */
export async function ownedIngredients(
  prisma: PrismaClient,
  ids: readonly string[],
  runPrefix: string,
): Promise<OwnedIngredient[]> {
  if (ids.length === 0) return [];
  const rows = await prisma.ingredient.findMany({
    where: { id: { in: [...ids] } },
    select: {
      id: true,
      name: true,
      isArchived: true,
      _count: {
        select: { inventoryMovements: true, stockAlerts: true, recipeIngredients: true, orderRequirements: true },
      },
    },
  });
  const foreign = rows.filter((row) => !row.name.startsWith(`${runPrefix} `)).length;
  if (foreign > 0) {
    throw new Error(`Refusing to clean up: ${String(foreign)} tracked ingredient id(s) are not owned by ${runPrefix}.`);
  }
  return rows.map((row) => ({
    id: row.id,
    isArchived: row.isArchived,
    dependencyFree:
      row._count.inventoryMovements +
        row._count.stockAlerts +
        row._count.recipeIngredients +
        row._count.orderRequirements ===
      0,
  }));
}

/**
 * Maintenance Phase 5 (D5): the runtime role can no longer DELETE orders, order snapshots, tables, menu rows or
 * ingredients, so suites retain their run-owned rows instead of deleting them. Retained rows are retired with the
 * UPDATEs the runtime role legitimately holds, never with elevated privileges.
 */
export const RETAINED_CANCEL_REASON =
  'Isolated test cleanup: retained run fixture';
const RUN_PREFIX = /^zz-[a-z0-9]+-[0-9a-f]{8}$/;

/**
 * Cancels the given run orders that are still PENDING and untouched, exactly like OrderCancelService (same columns,
 * same guards), so retained orders leave the active queues. Accepted, served or paid orders keep their history.
 */
export async function cancelRetainedPendingOrders(
  prisma: PrismaClient,
  orderIds: readonly string[],
  actorId: string,
): Promise<number> {
  if (orderIds.length === 0) return 0;
  const { count } = await prisma.order.updateMany({
    where: {
      id: { in: [...orderIds] },
      status: 'PENDING',
      acceptedAt: null,
      inventoryDeductedAt: null,
      paymentStatus: 'UNPAID',
      cancelledAt: null,
    },
    data: {
      status: 'CANCELLED',
      cancelledById: actorId,
      cancelledAt: new Date(),
      cancelReason: RETAINED_CANCEL_REASON,
      version: { increment: 1 },
    },
  });
  return count;
}

/**
 * Retires this run's menu rows and alert-free ingredients (dish archived and unavailable, category inactive,
 * ingredient archived) so they leave every active and public view. Refuses any prefix that is not a run prefix
 * (zz-<suite>-<8 hex>), so it can never touch shared fixtures or business data.
 */
export async function retireRunCatalog(
  prisma: PrismaClient,
  runPrefix: string,
): Promise<void> {
  if (!RUN_PREFIX.test(runPrefix))
    throw new Error('Refusing to retire rows: not a run prefix.');
  const named = { name: { startsWith: runPrefix } };
  await prisma.menuItem.updateMany({
    where: { ...named, OR: [{ isArchived: false }, { isAvailable: true }] },
    data: { isArchived: true, isAvailable: false },
  });
  await prisma.menuCategory.updateMany({
    where: { ...named, isActive: true },
    data: { isActive: false },
  });
  await prisma.ingredient.updateMany({
    where: {
      ...named,
      isArchived: false,
      stockAlerts: { none: { openKey: { not: null } } },
    },
    data: { isArchived: true },
  });
}

/**
 * Archives the not yet archived rows through IngredientsService.update, i.e. the real workflow that also resolves the
 * open F17 alert. Tries every row and reports all failures together.
 */
export async function archiveThroughService(
  service: Pick<IngredientsService, 'update'>,
  rows: readonly OwnedIngredient[],
  actor: AuthenticatedStaff | undefined,
): Promise<void> {
  const pending = rows.filter((row) => !row.isArchived);
  if (pending.length === 0) return;
  if (actor === undefined) throw new Error('Cannot archive retained fixtures: no actor (beforeAll did not finish).');
  const failures: Error[] = [];
  for (const row of pending) {
    try {
      await service.update(row.id, Object.assign(new UpdateIngredientDto(), { isArchived: true }), actor);
    } catch (error: unknown) {
      failures.push(new Error(`Archiving fixture ingredient ${row.id} failed`, { cause: error }));
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `${String(failures.length)} retained fixture(s) could not be archived`);
  }
}

/** Fails if a tracked ingredient still has an open F17 alert episode, or is still active. */
export async function assertRetainedArchivedWithoutOpenAlerts(
  prisma: PrismaClient,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  const active = await prisma.ingredient.count({ where: { id: { in: [...ids] }, isArchived: false } });
  const open = await prisma.stockAlert.count({ where: { ingredientId: { in: [...ids] }, openKey: { not: null } } });
  if (active > 0 || open > 0) {
    throw new Error(`Retained fixtures not clean: ${String(active)} still active, ${String(open)} open alert(s).`);
  }
}

/** Fails if this run created an ingredient that it did not track (it would escape cleanup). */
export async function assertNoUntrackedRunIngredients(
  prisma: PrismaClient,
  runPrefix: string,
  ids: readonly string[],
): Promise<void> {
  const untracked = await prisma.ingredient.count({
    where: { name: { startsWith: `${runPrefix} ` }, id: { notIn: [...ids] } },
  });
  if (untracked > 0) throw new Error(`${String(untracked)} ingredient(s) of ${runPrefix} were not tracked.`);
}
