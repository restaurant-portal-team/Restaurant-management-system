const fs = require('node:fs');
const https = require('node:https');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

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

const POLL_INTERVAL_MS = 60_000;
const MAX_STALE_MS = 300_000;
const SHUTDOWN_TIMEOUT_MS = 20_000;

let vaultToken = null;
let tokenExpiresAt = 0;
let activePassword = null;
let lastVerifiedAt = 0;
let backend = null;
let stopping = false;

function failure(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function safeCode(error) {
  const code = error?.code;

  return typeof code === 'string' &&
    /^[A-Z0-9_]{1,80}$/.test(code)
    ? code
    : 'UNEXPECTED_ERROR';
}

function vaultRequest(path, method = 'GET', body, token) {
  return new Promise((resolve, reject) => {
    const headers = {
      'Content-Type': 'application/json',
    };

    if (token) headers['X-Vault-Token'] = token;

    const req = https.request(
      `${VAULT_ADDR}/v1/${path}`,
      {
        method,
        headers,
        ca: fs.readFileSync('/vault-ca/ca.crt'),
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
            reject(failure(`VAULT_HTTP_${res.statusCode}`));
            return;
          }

          try {
            resolve(JSON.parse(raw));
          } catch {
            reject(failure('VAULT_INVALID_RESPONSE'));
          }
        });

        res.on('error', reject);
      },
    );

    req.on('timeout', () => {
      req.destroy(failure('VAULT_TIMEOUT'));
    });

    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function authenticate() {
  const jwt = fs.readFileSync('/vault-token/token', 'utf8').trim();

  const result = await vaultRequest(
    'auth/restaurant-eks/login',
    'POST',
    {
      role: 'restaurant-backend',
      jwt,
    },
  );

  const auth = result.auth;
  const policies = auth?.policies ?? [];

  if (
    !auth?.client_token ||
    policies.length !== 1 ||
    policies[0] !== 'restaurant-backend' ||
    !Number.isFinite(auth.lease_duration) ||
    auth.lease_duration <= 0
  ) {
    throw failure('INVALID_VAULT_IDENTITY');
  }

  vaultToken = auth.client_token;
  tokenExpiresAt = Date.now() + auth.lease_duration * 1000;

  console.log('PASS: Vault workload authenticated');
}

async function getCredentials(retry = true) {
  if (
    !vaultToken ||
    Date.now() >= tokenExpiresAt - 60_000
  ) {
    await authenticate();
  }

  try {
    const result = await vaultRequest(
      'database/static-creds/restaurant-app',
      'GET',
      undefined,
      vaultToken,
    );

    const credentials = result.data;

    if (
      credentials?.username !== DB_USER ||
      typeof credentials?.password !== 'string' ||
      !credentials.password
    ) {
      throw failure('INVALID_DATABASE_CREDENTIALS');
    }

    return credentials;
  } catch (error) {
    if (error.code === 'VAULT_HTTP_403' && retry) {
      vaultToken = null;
      return getCredentials(false);
    }

    throw error;
  }
}

function databaseUrl(password) {
  return (
    `postgresql://${DB_USER}:` +
    `${encodeURIComponent(password)}` +
    `@${DB_HOST}:5432/${DB_NAME}` +
    '?schema=public' +
    '&sslmode=verify-full' +
    '&sslrootcert=/rds-ca/ca.pem'
  );
}

async function verifyDatabase(url) {
  const client = new Client({
    connectionString: url,
    options: '-c TimeZone=UTC',
    connectionTimeoutMillis: 10000,
    query_timeout: 10000,
  });

  try {
    await client.connect();

    const result = await client.query(`
      SELECT current_user AS username,
             session_user AS session,
             current_database() AS database,
             current_setting('TimeZone') AS timezone,
             ssl
      FROM pg_stat_ssl
      WHERE pid = pg_backend_pid()
    `);

    const row = result.rows[0];

    if (
      row?.username !== DB_USER ||
      row?.session !== DB_USER ||
      row?.database !== DB_NAME ||
      row?.timezone !== 'UTC' ||
      !row?.ssl
    ) {
      throw failure('DATABASE_IDENTITY_CHECK_FAILED');
    }
  } finally {
    await client.end();
  }
}

function startBackend(url) {
  if (stopping) return;

  const env = {
    ...process.env,
    DATABASE_URL: url,
  };

  delete env.VAULT_ADDR;
  delete env.DB_HOST;

  const child = spawn(
    process.execPath,
    ['/app/dist/main.js'],
    {
      cwd: '/app',
      env,
      stdio: 'inherit',
    },
  );

  backend = child;

  child.on('error', () => {
    if (!stopping && backend === child) {
      console.error('FAIL: Backend process error');
      void shutdown(1);
    }
  });

  child.on('exit', (code, signal) => {
    if (!stopping && backend === child) {
      console.error(
        `FAIL: Unexpected backend exit (${code ?? signal})`,
      );

      void shutdown(1);
    }
  });

  console.log('Backend process started');
}

async function stopBackend() {
  const child = backend;
  backend = null;

  if (
    !child ||
    !child.pid ||
    child.exitCode !== null ||
    child.signalCode !== null
  ) {
    return;
  }

  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, SHUTDOWN_TIMEOUT_MS);

    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });

    child.kill('SIGTERM');
  });
}

async function shutdown(exitCode = 0) {
  if (stopping) return;

  stopping = true;

  console.log('Stopping backend supervisor');

  await stopBackend();

  vaultToken = null;
  activePassword = null;

  process.exit(exitCode);
}

process.on('SIGTERM', () => {
  void shutdown(0);
});

process.on('SIGINT', () => {
  void shutdown(0);
});

async function main() {
  for (const key of [
    'DATABASE_URL',
    'MIGRATION_DATABASE_URL',
    'SHADOW_DATABASE_URL',
  ]) {
    if (process.env[key] !== undefined) {
      throw failure('UNEXPECTED_DATABASE_ENVIRONMENT');
    }
  }

  while (!stopping) {
    try {
      const credentials = await getCredentials();

      if (stopping) return;

      const changed = credentials.password !== activePassword;

      if (changed || !backend) {
        const url = databaseUrl(credentials.password);

        await verifyDatabase(url);

        if (stopping) return;

        if (backend) {
          console.log('Database password rotation detected');

          await stopBackend();
        }

        if (stopping) return;

        activePassword = credentials.password;

        startBackend(url);

        console.log('PASS: Verified runtime credentials');
      }

      lastVerifiedAt = Date.now();
    } catch (error) {
      console.error(
        `Credential refresh failed: ${safeCode(error)}`,
      );

      if (
        !backend ||
        Date.now() - lastVerifiedAt >= MAX_STALE_MS
      ) {
        await shutdown(1);
        return;
      }
    }

    await new Promise((resolve) => {
      setTimeout(resolve, POLL_INTERVAL_MS);
    });
  }
}

main().catch((error) => {
  console.error(`FAIL: ${safeCode(error)}`);
  void shutdown(1);
});