import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline/promises';

import {
  hashPassword,
  newPasswordProblem,
  normalizeEmail,
} from '/app/src/auth/password.ts';

import { uuidV7 } from '/app/scripts/auth/uuid-v7.ts';

import { assertUtcSession } from '/app/src/prisma/utc-session.ts';

const { Client } = createRequire('/app/package.json')('pg');

// Set by scripts/restonex.ps1 from Terraform outputs through the ConfigMap restaurant-runtime.
const VAULT_ADDR = process.env.VAULT_ADDR ?? '';
const DB_HOST = process.env.DB_HOST ?? '';

if (
  !/^https:\/\/[0-9.]+:8200$/.test(VAULT_ADDR) ||
  !/^[a-z0-9.-]+\.rds\.amazonaws\.com$/.test(DB_HOST)
) {
  console.error('FAIL: INVALID_RUNTIME_ADDRESSES');
  process.exit(1);
}

const DB_NAME = 'restaurant_prod';
const DB_USER = 'restaurant_app';
const BOOTSTRAP_LOCK_KEY = 732_004_101;

function vaultRequest(path, method, body, token) {
  return new Promise((resolve, reject) => {
    const headers = {
      'Content-Type': 'application/json',
    };

    if (token) headers['X-Vault-Token'] = token;

    const req = request(
      `${VAULT_ADDR}/v1/${path}`,
      {
        method,
        headers,
        ca: readFileSync('/vault-ca/ca.crt'),
        rejectUnauthorized: true,
        timeout: 10000,
      },
      (res) => {
        let raw = '';

        res.on('data', (chunk) => {
          raw += chunk;
        });

        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(new Error(`VAULT_HTTP_${res.statusCode}`));
            return;
          }

          try {
            resolve(JSON.parse(raw));
          } catch {
            reject(new Error('VAULT_INVALID_RESPONSE'));
          }
        });

        res.on('error', reject);
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('VAULT_TIMEOUT'));
    });

    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function getCredentials() {
  const jwt = readFileSync('/vault-token/token', 'utf8').trim();

  const login = await vaultRequest(
    'auth/restaurant-eks/login',
    'POST',
    {
      role: 'restaurant-backend',
      jwt,
    },
  );

  const auth = login.auth;

  if (
    !auth?.client_token ||
    auth.policies?.length !== 1 ||
    auth.policies[0] !== 'restaurant-backend'
  ) {
    throw new Error('INVALID_VAULT_IDENTITY');
  }

  const result = await vaultRequest(
    'database/static-creds/restaurant-app',
    'GET',
    undefined,
    auth.client_token,
  );

  if (
    result.data?.username !== DB_USER ||
    typeof result.data?.password !== 'string' ||
    !result.data.password
  ) {
    throw new Error('INVALID_DATABASE_CREDENTIALS');
  }

  console.log('PASS: Vault runtime credentials');

  return result.data;
}

function readHidden(prompt) {
  const { stdin, stdout } = process;

  if (!stdin.isTTY) {
    throw new Error('INTERACTIVE_TERMINAL_REQUIRED');
  }

  return new Promise((resolve, reject) => {
    let value = '';

    function finish(error) {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');

      if (error) reject(error);
      else resolve(value);
    }

    function onData(chunk) {
      for (const char of chunk) {
        if (char === '\u0003') {
          finish(new Error('CANCELLED'));
          return;
        }

        if (char === '\r' || char === '\n') {
          finish();
          return;
        }

        if (char === '\u0008' || char === '\u007f') {
          value = value.slice(0, -1);
        } else if (char >= ' ') {
          value += char;
        }
      }
    }

    stdout.write(prompt);
    stdin.setEncoding('utf8');
    stdin.setRawMode(true);
    stdin.on('data', onData);
    stdin.resume();
  });
}

async function main() {
  if (!process.stdin.isTTY) {
    throw new Error('INTERACTIVE_TERMINAL_REQUIRED');
  }

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  let fullName;
  let email;

  try {
    fullName = (await rl.question('Owner full name: '))
      .trim()
      .replace(/\s+/g, ' ');

    email = normalizeEmail(
      await rl.question('Owner email: '),
    );

    const confirmation = await rl.question(
      'Type restaurant_prod to confirm target: ',
    );

    if (confirmation !== DB_NAME) {
      throw new Error('INVALID_TARGET_CONFIRMATION');
    }
  } finally {
    rl.close();
  }

  if (!fullName || fullName.length > 120) {
    throw new Error('INVALID_FULL_NAME');
  }

  if (
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    throw new Error('INVALID_EMAIL');
  }

  let password = await readHidden('Owner password: ');

  const problem = newPasswordProblem(password, email);

  if (problem) {
    console.error(problem);
    throw new Error('PASSWORD_POLICY_FAILED');
  }

  if ((await readHidden('Repeat password: ')) !== password) {
    throw new Error('PASSWORDS_DO_NOT_MATCH');
  }

  const passwordHash = await hashPassword(password);
  password = undefined;

  const credentials = await getCredentials();

  const client = new Client({
    host: DB_HOST,
    port: 5432,
    database: DB_NAME,
    user: DB_USER,
    password: credentials.password,
    ssl: {
      ca: readFileSync('/rds-ca/ca.pem', 'utf8'),
      rejectUnauthorized: true,
    },
    options: '-c TimeZone=UTC',
    application_name: 'production-owner-bootstrap',
    connectionTimeoutMillis: 10000,
    query_timeout: 10000,
  });

  try {
    await client.connect();
    await assertUtcSession(client);

    const identity = await client.query(`
      SELECT
        current_user AS username,
        session_user AS session,
        current_database() AS database,
        ssl
      FROM pg_stat_ssl
      WHERE pid = pg_backend_pid()
    `);

    const row = identity.rows[0];

    if (
      row?.username !== DB_USER ||
      row?.session !== DB_USER ||
      row?.database !== DB_NAME ||
      !row?.ssl
    ) {
      throw new Error('DATABASE_IDENTITY_CHECK_FAILED');
    }

    console.log('PASS: Production database identity and TLS');

    await client.query('BEGIN');

    await client.query(
      'SELECT pg_advisory_xact_lock($1)',
      [BOOTSTRAP_LOCK_KEY],
    );

    const existing = await client.query(`
      SELECT count(*)::text AS count
      FROM public.users
      WHERE role = 'OWNER'
    `);

    if (existing.rows[0]?.count !== '0') {
      throw new Error('OWNER_ALREADY_EXISTS');
    }

    const id = uuidV7();

    await client.query(
      `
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
      `,
      [id, fullName, email, passwordHash],
    );

    await client.query('COMMIT');

    console.log('PASS: Production Owner created');
    console.log('Owner ID:', id);
    console.log('PRODUCTION-OWNER-BOOTSTRAP-PASS');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error) => {
  const value = error?.code || error?.message;

  const code =
    typeof value === 'string' &&
    /^[A-Z0-9_]{1,80}$/.test(value)
      ? value
      : 'UNEXPECTED_ERROR';

  console.error('FAIL:', code);
  process.exitCode = 1;
});