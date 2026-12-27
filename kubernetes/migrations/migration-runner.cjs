const fs = require('node:fs');
const https = require('node:https');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');

const { Client } = createRequire('/app/package.json')('pg');

const host = 'restaurant-prod-postgres.crs6844yiw68.us-east-2.rds.amazonaws.com';
const database = 'restaurant_prod';
const username = 'restaurant_migrator';

function vaultRequest(path, method, body, token) {
  return new Promise((resolve, reject) => {
    const headers = {
      'Content-Type': 'application/json',
    };

    if (token) headers['X-Vault-Token'] = token;

    const req = https.request(
      `https://10.0.11.50:8200/v1/${path}`,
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
            reject(new Error(`Vault HTTP ${res.statusCode}`));
            return;
          }

          try {
            resolve(JSON.parse(raw));
          } catch {
            reject(new Error('Invalid Vault response'));
          }
        });

        res.on('error', reject);
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('Vault timeout'));
    });

    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function main() {
  if (fs.existsSync('/app/.env.migrate')) {
    throw new Error('Unexpected migration environment file');
  }

  const mode = process.argv[2];

  if (!['preflight', 'deploy'].includes(mode)) {
    throw new Error('Invalid migration mode');
  }

  // Vault authentication

  const jwt = fs.readFileSync('/vault-token/token', 'utf8').trim();

  const auth = await vaultRequest(
    'auth/restaurant-eks/login',
    'POST',
    { role: 'restaurant-migrator', jwt },
  );

  const policies = auth.auth?.policies ?? [];

  if (
    !auth.auth?.client_token ||
    policies.length !== 1 ||
    policies[0] !== 'restaurant-migrator'
  ) {
    throw new Error('Unexpected Vault identity');
  }

  const secret = await vaultRequest(
    'restaurant/data/database/migrator',
    'GET',
    undefined,
    auth.auth.client_token,
  );

  const credentials = secret.data?.data;

  if (
    credentials?.username !== username ||
    !credentials?.password
  ) {
    throw new Error('Invalid migration credentials');
  }

  console.log('PASS: Vault migration credentials');

  // Production database verification

  const client = new Client({
    host,
    port: 5432,
    database,
    user: username,
    password: credentials.password,
    ssl: {
      ca: fs.readFileSync('/rds-ca/ca.pem', 'utf8'),
      rejectUnauthorized: true,
    },
    connectionTimeoutMillis: 10000,
  });

  try {
    await client.connect();

    const result = await client.query(`
      SELECT
        current_database() AS database,
        current_user AS username,
        pg_get_userbyid(datdba) AS owner,
        has_schema_privilege(
          current_user, 'public', 'CREATE'
        ) AS can_create,
        current_setting('TimeZone') AS timezone,
        s.ssl,
        s.version
      FROM pg_database d
      CROSS JOIN pg_stat_ssl s
      WHERE d.datname = current_database()
        AND s.pid = pg_backend_pid()
    `);

    const identity = result.rows[0];

    if (
      identity.database !== database ||
      identity.username !== username ||
      identity.owner !== username ||
      !identity.can_create ||
      !identity.ssl
    ) {
      throw new Error('Database identity verification failed');
    }

    console.log('PASS: Production database identity');
    console.log('PASS: Database ownership and CREATE permission');
    console.log('PASS: Verified database TLS');
    console.log('TLS version:', identity.version);
    console.log('Database timezone:', identity.timezone);

    const objects = await client.query(`
      SELECT count(*)::integer AS total
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
    `);

    if (objects.rows[0].total !== 0) {
      throw new Error('Production schema is not empty');
    }

    console.log('PASS: Production schema is empty');
  } finally {
    await client.end();
  }

  // Verify migration files

  const migrations = fs
    .readdirSync('/app/prisma/migrations', {
      withFileTypes: true,
    })
    .filter((entry) => entry.isDirectory());

  if (migrations.length !== 8) {
    throw new Error('Unexpected migration count');
  }

  console.log('PASS: Eight migration directories found');

  // Configure Prisma migration credentials in memory

  const migrationUrl =
    `postgresql://${username}:` +
    `${encodeURIComponent(credentials.password)}` +
    `@${host}:5432/${database}` +
    '?schema=public&sslmode=require' +
    '&sslaccept=strict&sslcert=/rds-ca/ca.pem' +
    '&connect_timeout=10';

  const env = {
    ...process.env,
    MIGRATION_DATABASE_URL: migrationUrl,
  };

  delete env.SHADOW_DATABASE_URL;
  delete env.DATABASE_URL;

  // Read-only Prisma migration status check

  const status = spawnSync(
    process.execPath,
    [
      '/app/node_modules/prisma/build/index.js',
      'migrate',
      'status',
    ],
    {
      cwd: '/app',
      env,
      encoding: 'utf8',
      timeout: 90000,
    },
  );

  const output = `${status.stdout ?? ''}\n${status.stderr ?? ''}`;

  if (
    !status.error &&
    status.status === 1 &&
    /8 migrations found/i.test(output) &&
    /not yet been applied|not been applied|not managed by Prisma Migrate/i.test(output)
  ) {
    console.log('PASS: Prisma confirms pending initial migrations');
  } else {
    const code = output.match(/\bP\d{4}\b/)?.[0] ?? 'unknown';

    throw new Error(
      `Unexpected Prisma status: exit=${status.status}, code=${code}`,
    );
  }

  console.log('PRODUCTION-MIGRATION-PREFLIGHT-PASS');

  // Stop here when running in preflight mode

  if (mode === 'preflight') return;

  // Apply production migrations

  console.log('Applying production migrations...');

  const deploy = spawnSync(
    process.execPath,
    [
      '/app/node_modules/prisma/build/index.js',
      'migrate',
      'deploy',
    ],
    {
      cwd: '/app',
      env,
      encoding: 'utf8',
    },
  );

  if (deploy.error || deploy.status !== 0) {
    const output = `${deploy.stdout ?? ''}\n${deploy.stderr ?? ''}`;
    const code = output.match(/\bP\d{4}\b/)?.[0] ?? 'unknown';

    throw new Error(
      `Migration deployment failed: exit=${deploy.status}, code=${code}`,
    );
  }

  console.log('PASS: Prisma migrate deploy');

  // Verify Prisma migration status after deployment

  const finalStatus = spawnSync(
    process.execPath,
    [
      '/app/node_modules/prisma/build/index.js',
      'migrate',
      'status',
    ],
    {
      cwd: '/app',
      env,
      encoding: 'utf8',
      timeout: 90000,
    },
  );

  if (finalStatus.error || finalStatus.status !== 0) {
    throw new Error('Post-migration status verification failed');
  }

  console.log('PASS: Prisma migration status is up to date');

  // Verify migration history directly from PostgreSQL

  const verifier = new Client({
    host,
    port: 5432,
    database,
    user: username,
    password: credentials.password,
    ssl: {
      ca: fs.readFileSync('/rds-ca/ca.pem', 'utf8'),
      rejectUnauthorized: true,
    },
    connectionTimeoutMillis: 10000,
  });

  try {
    await verifier.connect();

    const applied = await verifier.query(`
      SELECT migration_name, finished_at, rolled_back_at
      FROM public._prisma_migrations
    `);

    const expectedNames = migrations
      .map((entry) => entry.name)
      .sort();

    const appliedNames = applied.rows
      .map((row) => row.migration_name)
      .sort();

    if (
      applied.rows.length !== 8 ||
      JSON.stringify(expectedNames) !== JSON.stringify(appliedNames) ||
      applied.rows.some(
        (row) => !row.finished_at || row.rolled_back_at
      )
    ) {
      throw new Error('Migration history verification failed');
    }

    console.log('PASS: All eight migrations successfully applied');
  } finally {
    await verifier.end();
  }

  console.log('PRODUCTION-MIGRATION-DEPLOY-PASS');
}

main().catch((error) => {
  console.error('FAIL:', error.code || error.message);
  process.exitCode = 1;
});