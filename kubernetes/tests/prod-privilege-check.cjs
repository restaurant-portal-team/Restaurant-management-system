const fs = require('node:fs');
const https = require('node:https');
const { createRequire } = require('node:module');

const { Client } = createRequire('/app/package.json')('pg');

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
  const { readPrivilegeSnapshot } = await import(
    'file:///app/scripts/db/privilege-snapshot.ts'
  );

  const { comparePrivileges } = await import(
    'file:///app/scripts/db/privilege-contract.ts'
  );

  const jwt = fs.readFileSync('/vault-token/token', 'utf8').trim();

  const auth = await vaultRequest(
    'auth/restaurant-eks/login',
    'POST',
    { role: 'restaurant-backend', jwt },
  );

  const policies = auth.auth?.policies ?? [];

  if (
    !auth.auth?.client_token ||
    policies.length !== 1 ||
    policies[0] !== 'restaurant-backend'
  ) {
    throw new Error('Unexpected Vault identity');
  }

  const result = await vaultRequest(
    'database/static-creds/restaurant-app',
    'GET',
    undefined,
    auth.auth.client_token,
  );

  const credentials = result.data;

  if (
    credentials?.username !== 'restaurant_app' ||
    !credentials?.password
  ) {
    throw new Error('Invalid runtime credentials');
  }

  const client = new Client({
    host: 'restaurant-prod-postgres.crs6844yiw68.us-east-2.rds.amazonaws.com',
    port: 5432,
    database: 'restaurant_prod',
    user: credentials.username,
    password: credentials.password,
    ssl: {
      ca: fs.readFileSync('/rds-ca/ca.pem', 'utf8'),
      rejectUnauthorized: true,
    },
    connectionTimeoutMillis: 10000,
  });

  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');

    try {
      const identity = await client.query(`
        SELECT current_user AS role,
               session_user AS session,
               current_database() AS db,
               current_setting('transaction_read_only') AS ro,
               ssl, version
        FROM pg_stat_ssl
        WHERE pid = pg_backend_pid()
      `);

      const row = identity.rows[0];

      if (
        row.role !== 'restaurant_app' ||
        row.session !== 'restaurant_app' ||
        row.db !== 'restaurant_prod' ||
        row.ro !== 'on' ||
        !row.ssl
      ) {
        throw new Error('Database identity verification failed');
      }

      console.log('PASS: Runtime identity and verified TLS');
      console.log('PASS: Read-only transaction');

      const snapshot = await readPrivilegeSnapshot(
        client,
        'restaurant_app',
        'restaurant_migrator',
      );

      const differences = comparePrivileges(snapshot, {
        owner: 'restaurant_migrator',
        mode: 'provisioned',
      });

      for (const difference of differences) {
        console.log(`FAIL: ${difference}`);
      }

      if (differences.length !== 0) {
        throw new Error(
          `${differences.length} privilege differences found`,
        );
      }

      console.log(
        `PASS: ${snapshot.relations.length} relations, ` +
        `${snapshot.functions.length} functions: exact match`,
      );

      console.log('PRODUCTION-PRIVILEGE-CONTRACT-PASS');
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error('FAIL:', error.code || error.name);
  process.exitCode = 1;
});