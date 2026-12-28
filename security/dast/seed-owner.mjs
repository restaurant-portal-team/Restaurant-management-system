import { createRequire } from 'node:module';

import {
  hashPassword,
  newPasswordProblem,
} from '/app/src/auth/password.ts';

import { uuidV7 } from '/app/scripts/auth/uuid-v7.ts';

const { Client } = createRequire('/app/package.json')('pg');

const email = 'dast-owner@example.com';
const password = process.env.DAST_OWNER_PASSWORD;

if (!password || newPasswordProblem(password, email)) {
  throw new Error('INVALID_TEST_PASSWORD');
}

if (!process.env.DAST_APP_PASSWORD) {
  throw new Error('MISSING_TEST_DATABASE_PASSWORD');
}

const client = new Client({
  host: 'dast-db',
  port: 5432,
  database: 'restaurant_dast',
  user: 'restaurant_app',
  password: process.env.DAST_APP_PASSWORD,
  options: '-c TimeZone=UTC',
  connectionTimeoutMillis: 10000,
});

try {
  await client.connect();

  const result = await client.query(`
    SELECT current_database() AS database,
           current_user AS username
  `);

  const identity = result.rows[0];

  if (
    identity.database !== 'restaurant_dast' ||
    identity.username !== 'restaurant_app'
  ) {
    throw new Error('REFUSING_NON_DAST_DATABASE');
  }

  await client.query('BEGIN');

  await client.query(
    'SELECT pg_advisory_xact_lock($1)',
    [732004101]
  );

  const existing = await client.query(`
    SELECT count(*)::text AS count
    FROM public.users
    WHERE role = 'OWNER'
  `);

  if (existing.rows[0].count !== '0') {
    throw new Error('TEST_OWNER_ALREADY_EXISTS');
  }

  const passwordHash = await hashPassword(password);

  await client.query(`
    INSERT INTO public.users (
      id, full_name, email, password_hash,
      role, is_active, activated_at,
      created_at, updated_at
    )
    VALUES (
      $1, $2, $3, $4,
      'OWNER', true, now(),
      now(), now()
    )
  `, [
    uuidV7(),
    'DAST Test Owner',
    email,
    passwordHash,
  ]);

  await client.query('COMMIT');

  console.log('PASS: Disposable DAST owner created');
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('FAIL: DAST owner bootstrap');
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}