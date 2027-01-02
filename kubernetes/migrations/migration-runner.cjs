const fs = require('node:fs');
const https = require('node:https');
const { spawnSync } = require('node:child_process');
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
const host = DB_HOST;
const database = 'restaurant_prod';
const username = 'restaurant_migrator';

function vaultRequest(path, method, body, token) {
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

function prisma(operation, env) {
  const result = spawnSync(
    process.execPath,
    ['/app/node_modules/prisma/build/index.js', 'migrate', operation],
    { cwd: '/app', env, encoding: 'utf8', ...(operation === 'status' && { timeout: 90000 }) },
  );
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;

  return { ok: !result.error && result.status === 0, status: result.status, output };
}

// Only the error code is reported: Prisma output can contain the database address.
function failure(text, { status, output }) {
  const code = output.match(/\bP\d{4}\b/)?.[0] ?? 'unknown';
  return new Error(`${text}: exit=${status}, code=${code}`);
}

// Returns the names of the applied migrations. A failed or rolled back migration always stops.
async function readHistory(client) {
  const { rows } = await client.query(`
    SELECT migration_name, finished_at, rolled_back_at
    FROM public._prisma_migrations
  `);

  if (rows.some((row) => !row.finished_at || row.rolled_back_at)) {
    throw new Error('The migration history contains an unfinished migration');
  }

  return rows.map((row) => row.migration_name).sort();
}

async function main() {
  if (fs.existsSync('/app/.env.migrate')) {
    throw new Error('Unexpected migration environment file');
  }

  const mode = process.argv[2];

  // restored: the database must already contain tables, so lost data is never mistaken for a new database.
  const source = process.argv[3];

  if (
    !['preflight', 'deploy'].includes(mode) ||
    !['restored', 'empty'].includes(source)
  ) {
    throw new Error('Invalid migration mode');
  }

  const names = fs
    .readdirSync('/app/prisma/migrations', { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  if (names.length === 0) {
    throw new Error('The image contains no migrations');
  }

  let pending = names;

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
      SELECT
        count(*)::integer AS total,
        count(*) FILTER (WHERE c.relname = '_prisma_migrations')::integer AS history
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
    `);

    const { total, history } = objects.rows[0];

    if (total === 0 && source === 'restored') {
      throw new Error('Production schema is empty');
    }

    if (total > 0 && history !== 1) {
      throw new Error('The database has tables but no migration history');
    }

    if (total > 0) {
      const applied = await readHistory(client);

      // The history must be the beginning of the list in this image: an older image is never used on a newer database.
      if (JSON.stringify(applied) !== JSON.stringify(names.slice(0, applied.length))) {
        throw new Error('The database history does not belong to this image');
      }

      pending = names.slice(applied.length);
    }

    console.log(`PASS: ${names.length - pending.length} migration(s) applied, ${pending.length} pending`);
    for (const name of pending) console.log(`  pending: ${name}`);
  } finally {
    await client.end();
  }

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

  const before = prisma('status', env);

  if (
    pending.length === 0
      ? !before.ok
      : before.status !== 1 ||
        !/not yet been applied|not been applied|not managed by Prisma Migrate/i.test(before.output)
  ) {
    throw failure('Unexpected Prisma status', before);
  }

  console.log('PASS: Prisma confirms the migration status');

  if (mode === 'preflight') {
    console.log('PRODUCTION-MIGRATION-PREFLIGHT-PASS');
    return;
  }

  if (pending.length > 0) {
    console.log(`Applying ${pending.length} migration(s)...`);

    const deploy = prisma('deploy', env);
    if (!deploy.ok) throw failure('Migration deployment failed', deploy);

    console.log('PASS: Prisma migrate deploy');
  }

  const after = prisma('status', env);
  if (!after.ok) throw failure('Post-migration status verification failed', after);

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

    if (JSON.stringify(await readHistory(verifier)) !== JSON.stringify(names)) {
      throw new Error('Migration history verification failed');
    }

    console.log(`PASS: All ${names.length} migrations successfully applied`);
  } finally {
    await verifier.end();
  }

  console.log('PRODUCTION-MIGRATION-DEPLOY-PASS');
}

main().catch((error) => {
  console.error('FAIL:', error.code || error.message);
  process.exitCode = 1;
});