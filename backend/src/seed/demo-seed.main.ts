/**
 * npm run seed:demo -- --database=<restaurant_test|restaurant_dev> --owner-id=<uuid> --confirm=<database>
 *
 * F21 (decision D2) dev-only demo seed. Requires `npm run build` first (runs from dist/). See README "Demo seed".
 * - Reads DATABASE_URL privately from backend/.env (runtime role) and replaces only the database name with the
 *   confirmed, allowlisted target; prints no URL, password, token or link.
 * - Order of checks: arguments -> NODE_ENV (process AND backend/.env) -> a read-only preflight connection that verifies
 *   the connected database, role and active owner -> only then the seed's own Nest context (DemoSeedModule, which has
 *   no background tasks or startup writers) -> the same identity check again through Prisma -> plan -> writes.
 * - Refuses (exit 1, nothing written) on NODE_ENV=production, an unlisted database, a missing or mismatched
 *   --confirm, an unexpected connected database/role, an owner id that is not an active OWNER, or a conflict
 *   with existing records (see demo-seed.runner.ts).
 * - Stock emails are forced off for this process (STOCK_EMAIL_ENABLED=false).
 */
import 'reflect-metadata';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { HttpException, Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import {
  assertConnectedIdentity,
  assertSeedEnvironment,
  assertSeedOwner,
  type ConnectedIdentity,
  parseSeedArgs,
  SeedRefusal,
  targetDatabaseUrl,
} from './demo-seed.guard.js';
import { DemoSeedRunner, type SeedEntity } from './demo-seed.runner.js';

const logger = new Logger('DemoSeed');

async function main(): Promise<void> {
  const args = parseSeedArgs(process.argv.slice(2));
  assertSeedEnvironment(process.env);

  const envFile = resolve(process.cwd(), '.env');
  if (!existsSync(envFile))
    throw new SeedRefusal('Run from backend/ with backend/.env present.');
  const fileEnv = parseEnv(readFileSync(envFile, 'utf8'));
  // ConfigModule would also read NODE_ENV from backend/.env, so a production file configuration refuses too.
  assertSeedEnvironment(fileEnv);
  const baseUrl = fileEnv.DATABASE_URL;
  if (baseUrl === undefined)
    throw new SeedRefusal('DATABASE_URL is missing in backend/.env.');
  const targetUrl = targetDatabaseUrl(baseUrl, args.database);

  // Preflight BEFORE any application code starts: read-only transaction, identity and owner only.
  const preflight = new pg.Client({
    connectionString: targetUrl,
    application_name: 'demo-seed-preflight',
  });
  try {
    await preflight.connect();
    await preflight.query('BEGIN READ ONLY');
    const who = await preflight.query<ConnectedIdentity>(
      'SELECT current_database() AS database, current_user AS role',
    );
    const first = who.rows[0];
    if (first === undefined)
      throw new SeedRefusal('Could not read the connected database identity.');
    assertConnectedIdentity(args, first);
    const owners = await preflight.query<{ role: string; isActive: boolean }>(
      'SELECT role::text AS role, is_active AS "isActive" FROM users WHERE id = $1::uuid',
      [args.ownerId],
    );
    const row = owners.rows[0];
    if (row?.role !== 'OWNER' || !row.isActive) {
      throw new SeedRefusal(
        '--owner-id must belong to an active OWNER account. Nothing was written.',
      );
    }
    await preflight.query('COMMIT');
  } catch (error: unknown) {
    if (error instanceof SeedRefusal) throw error;
    throw new SeedRefusal(
      'Preflight connection to the target database failed. Nothing was written.',
    );
  } finally {
    await preflight.end().catch(() => undefined);
  }

  // Process environment wins over backend/.env in ConfigModule, so the context below connects to the target only.
  process.env.DATABASE_URL = targetUrl;
  process.env.STOCK_EMAIL_ENABLED = 'false';

  const { DemoSeedModule } = await import('./demo-seed.module.js');
  const { PrismaService } = await import('../prisma/prisma.service.js');
  const { TablesService } = await import('../tables/tables.service.js');
  const { IngredientsService } =
    await import('../ingredients/ingredients.service.js');
  const { MenuService } = await import('../menu/menu.service.js');
  const { RecipesService } = await import('../recipes/recipes.service.js');
  const { StaffService } = await import('../staff/staff.service.js');

  const app = await NestFactory.createApplicationContext(DemoSeedModule);
  try {
    const prisma = app.get(PrismaService);
    // Second identity check through the connection the services actually use.
    const identity = (
      await prisma.$queryRaw<
        ConnectedIdentity[]
      >`SELECT current_database() AS database, current_user AS role`
    )[0];
    if (identity === undefined)
      throw new SeedRefusal('Could not read the connected database identity.');
    assertConnectedIdentity(args, identity);

    const owner = await prisma.user.findUnique({
      where: { id: args.ownerId },
      select: {
        id: true,
        fullName: true,
        email: true,
        role: true,
        isActive: true,
      },
    });
    assertSeedOwner(owner);

    logger.log(
      `identity verified: database=${identity.database} role=${identity.role}`,
    );
    const runner = new DemoSeedRunner(
      {
        tables: app.get(TablesService),
        ingredients: app.get(IngredientsService),
        menu: app.get(MenuService),
        recipes: app.get(RecipesService),
        staff: app.get(StaffService),
      },
      // Audit actor only; the seed holds no session (sessionId is not used by these services).
      {
        id: owner.id,
        fullName: owner.fullName,
        email: owner.email,
        role: 'OWNER',
        sessionId: 'demo-seed',
      },
    );
    const summary = await runner.run();
    for (const entity of [
      'ingredients',
      'categories',
      'dishes',
      'tables',
      'staff',
    ] satisfies SeedEntity[]) {
      logger.log(
        `${entity}: created ${String(summary.created[entity].length)}, already present ${String(
          summary.existing[entity].length,
        )}`,
      );
    }
    if (summary.resumed.length > 0)
      logger.log(
        `dishes completed from an interrupted run: ${String(summary.resumed.length)}`,
      );
    logger.log(
      'demo seed finished. Ordering links and staff setup links are issued by the owner in the UI.',
    );
  } finally {
    await app.close();
  }
}

main().catch((error: unknown) => {
  if (error instanceof SeedRefusal) {
    logger.error(error.message);
  } else if (error instanceof HttpException) {
    // Service rejections carry the same safe, user-facing messages the API returns.
    logger.error(`demo seed stopped: ${error.message}`);
  } else {
    // Never echo raw errors: they could contain connection details.
    logger.error(
      `demo seed failed (${error instanceof Error ? error.name : 'unknown error'}).`,
    );
  }
  process.exitCode = 1;
});
