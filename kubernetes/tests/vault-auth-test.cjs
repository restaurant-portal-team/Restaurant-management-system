const fs = require('node:fs');
const https = require('node:https');

const ca = fs.readFileSync('/vault-ca/ca.crt');
const jwt = fs.readFileSync('/vault-token/token', 'utf8').trim();
const workload = process.env.WORKLOAD;

function request(path, method = 'GET', body, token) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : undefined;

    const headers = {
      'Content-Type': 'application/json',
    };

    if (token) headers['X-Vault-Token'] = token;

    const req = https.request(
      `${process.env.VAULT_ADDR}/v1/${path}`,
      {
        method,
        headers,
        ca,
        rejectUnauthorized: true,
        timeout: 10000,
      },
      (res) => {
        let raw = '';

        res.on('data', (chunk) => {
          raw += chunk;
        });

        res.on('end', () => {
          let data;

          try {
            data = JSON.parse(raw);
          } catch {
            data = {};
          }

          resolve({ status: res.statusCode, data });
        });

        res.on('error', reject);
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('Vault connection timeout'));
    });

    req.on('error', reject);
    req.end(payload);
  });
}

async function login(role) {
  return request('auth/restaurant-eks/login', 'POST', {
    role,
    jwt,
  });
}

async function expectDenied(result, label) {
  if (![400, 403].includes(result.status)) {
    throw new Error(`${label}: unexpected HTTP ${result.status}`);
  }

  console.log(`PASS: ${label}`);
}

async function main() {
  if (workload === 'frontend') {
    await expectDenied(
      await login('restaurant-backend'),
      'Frontend cannot authenticate as backend',
    );

    await expectDenied(
      await login('restaurant-migrator'),
      'Frontend cannot authenticate as migrator',
    );

    return;
  }

  const backend = workload === 'backend';
  const role = backend
    ? 'restaurant-backend'
    : 'restaurant-migrator';

  const auth = await login(role);

  if (auth.status !== 200 || !auth.data.auth?.client_token) {
    throw new Error(`JWT authentication failed: HTTP ${auth.status}`);
  }

  const policies = auth.data.auth.policies ?? [];

  if (policies.length !== 1 || policies[0] !== role) {
    throw new Error('Unexpected Vault token policies');
  }

  const token = auth.data.auth.client_token;

  console.log('PASS: JWT authentication');
  console.log('PASS: Expected Vault policy');

  const allowedPath = backend
    ? 'database/static-creds/restaurant-app'
    : 'restaurant/data/database/migrator';

  const deniedPath = backend
    ? 'restaurant/data/database/migrator'
    : 'database/static-creds/restaurant-app';

  const result = await request(allowedPath, 'GET', undefined, token);

  const credentials = backend
    ? result.data.data
    : result.data.data?.data;

  const expectedUser = backend
    ? 'restaurant_app'
    : 'restaurant_migrator';

  if (
    result.status !== 200 ||
    credentials?.username !== expectedUser ||
    !credentials?.password
  ) {
    throw new Error('Authorized credential retrieval failed');
  }

  console.log('PASS: Authorized credentials retrieved');

  await expectDenied(
    await request(deniedPath, 'GET', undefined, token),
    'Cross-role credentials denied',
  );

  await expectDenied(
    await request('sys/mounts', 'GET', undefined, token),
    'Vault administration denied',
  );

  await expectDenied(
    await login(
      backend ? 'restaurant-migrator' : 'restaurant-backend',
    ),
    'Cross-role JWT authentication denied',
  );
}

main().catch((error) => {
  console.error('FAIL:', error.code || error.message);
  process.exitCode = 1;
});