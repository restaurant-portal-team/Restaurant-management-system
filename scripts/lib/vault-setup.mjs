// Initializes and configures a new Vault through the local Session Manager tunnel. Started by offline-backup.sh.
// It may run again after an interruption. Secrets are never printed. Recovery keys, generated passwords and, until
// the setup is finished, the root token exist only in the encrypted record (GPG AES-256, passphrase of the backup).
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';

const env = process.env;
const task = env.RX_VAULT_TASK; // check, setup or show
const secrets = new Set();

const USERS = {
  'vault-admin': { policy: 'vault-admin', ttl: 1800, max: 7200 },
  'vault-security-admin': { policy: 'vault-security-admin', ttl: 900, max: 3600 },
  mahnoor: { policy: 'restaurant-developer', ttl: 1800, max: 7200 },
};
const POLICIES = {
  'vault-admin': 'ansible/vault/policies/vault-admin.hcl',
  'vault-security-admin': 'ansible/vault/policies/vault-security-admin.hcl',
  'restaurant-developer': 'ansible/vault/policies/restaurant-developer.hcl',
  'vault-database-admin': 'database/provisioning/vault-database-admin.hcl',
  'restaurant-backend': 'database/provisioning/vault-restaurant-backend.hcl',
  'restaurant-migrator': 'database/provisioning/vault-restaurant-migrator.hcl',
};

class SetupError extends Error {}
const fail = (message) => {
  throw new SetupError(message);
};
const secret = (value) => {
  secrets.add(value);
  return value;
};
const generate = () => secret(randomBytes(24).toString('hex'));

// --- Encrypted record -------------------------------------------------------

function gpg(args, input) {
  // The MSYS build of GPG needs a POSIX path. The passphrase is the first line of standard input.
  const home = env.GNUPGHOME.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
  const result = spawnSync(
    'gpg',
    ['--batch', '--quiet', '--no-symkey-cache', '--pinentry-mode', 'loopback', '--passphrase-fd', '0', ...args],
    {
      input: `${env.RX_PASSPHRASE}\n${input}`,
      env: { PATH: env.PATH, SYSTEMROOT: env.SYSTEMROOT, GNUPGHOME: home },
      maxBuffer: 1 << 26,
    },
  );
  if (result.status !== 0) fail('the encrypted Vault record could not be read or written; check the passphrase');
  return result.stdout;
}

function readRecord() {
  if (!existsSync(env.RX_RECORD)) return null;
  // Read by node, because the path is a Windows path.
  const text = gpg(['--decrypt', '--', gpgPath(env.RX_RECORD)], '').toString('utf8');
  const record = JSON.parse(text);
  for (const value of [record.rootToken, ...(record.recoveryKeys ?? []), ...Object.values(record.passwords ?? {})]) {
    if (value) secret(value);
  }
  return record;
}

const gpgPath = (path) => path.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);

// Written completely and read back before it replaces the previous version.
function saveRecord(record) {
  const text = JSON.stringify(record);
  const next = `${env.RX_RECORD}.new`;
  writeFileSync(
    next,
    gpg(['--symmetric', '--cipher-algo', 'AES256', '--s2k-digest-algo', 'SHA512', '--s2k-count', '65011712', '--output', '-'], text),
    { mode: 0o600 },
  );
  if (gpg(['--decrypt', '--', gpgPath(next)], '').toString('utf8') !== text) fail('the encrypted Vault record could not be verified');
  renameSync(next, env.RX_RECORD);
}

// --- Vault API --------------------------------------------------------------

const ca = task === 'show' || !env.RX_VAULT_CA ? undefined : readFileSync(env.RX_VAULT_CA);
let token;
let certificateNames = '';

function send(method, path, body) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: Number(env.RX_VAULT_PORT),
        path: `/v1/${path}`,
        method,
        ca,
        agent: false,
        timeout: 60_000,
        headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Vault-Token': token } : {}) },
      },
      (res) => {
        certificateNames = res.socket.getPeerCertificate()?.subjectaltname ?? certificateNames;
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = {};
          try {
            if (text) data = JSON.parse(text);
          } catch {
            reject(new SetupError(`Vault sent an invalid answer for ${path}`));
            return;
          }
          resolve({ status: res.statusCode, data });
        });
      },
    );
    req.on('timeout', () => req.destroy(new SetupError(`Vault did not answer: ${path}`)));
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function vault(method, path, body, allowed = [200, 204]) {
  const answer = await send(method, path, body);
  if (!allowed.includes(answer.status)) {
    let reason = (answer.data.errors ?? []).join('; ');
    for (const value of secrets) reason = reason.split(value).join('***');
    fail(`Vault ${method} ${path}: HTTP ${answer.status} ${reason}`.trim());
  }
  return answer;
}

async function until(description, check) {
  for (let i = 0; i < 40; i++) {
    if (await check()) return;
    await sleep(Number(env.RX_VAULT_DELAY ?? 3000));
  }
  fail(`timeout: ${description}`);
}

// The Tailscale address is public configuration; the rebuild sets it for the local Vault client.
const shareAddress = (record) => {
  if (record?.complete && env.RX_ADDRESS_FILE) writeFileSync(env.RX_ADDRESS_FILE, record.address ?? '');
};
const step = (name) => console.log(`PASS: ${name}`);

// --- Setup ------------------------------------------------------------------

async function sealStatus() {
  const { data } = await vault('GET', 'sys/seal-status');
  if (data.type !== 'awskms' || data.storage_type !== 'raft') fail('Vault does not use Raft storage and the KMS seal');
  return data;
}

async function initialize(record) {
  const { data } = await vault('PUT', 'sys/init', { recovery_shares: 5, recovery_threshold: 3 });
  if (!data.root_token || data.recovery_keys_base64?.length !== 5) fail('Vault returned no complete recovery material');
  record.rootToken = secret(data.root_token);
  record.recoveryKeys = data.recovery_keys_base64.map(secret);
  record.recoveryThreshold = 3;
  saveRecord(record);
  step('Vault initialized; 5 recovery keys (3 needed) encrypted');
}

async function mount(kind, name, type, body) {
  const { data } = await vault('GET', `sys/${kind}`);
  const current = (data.data ?? data)[`${name}/`];
  if (current && current.type !== type) fail(`${name} exists with another type`);
  if (!current) await vault('POST', `sys/${kind}/${name}`, { type, ...body });
}

async function configureAudit() {
  const { data } = await vault('GET', 'sys/audit');
  if (!(data.data ?? data)['file/']) {
    await vault('PUT', 'sys/audit/file', { type: 'file', options: { file_path: '/var/log/vault/audit.log', mode: '0600' } });
  }
  step('audit log enabled');
}

async function configurePolicies() {
  for (const [name, file] of Object.entries(POLICIES)) {
    await vault('PUT', `sys/policies/acl/${name}`, { policy: readFileSync(`${env.RX_REPO}/${file}`, 'utf8') });
  }
  step(`${Object.keys(POLICIES).length} policies`);
}

async function configureUsers(record) {
  await mount('auth', 'userpass', 'userpass', {
    description: 'Vault administrator authentication',
    config: { default_lease_ttl: '30m', max_lease_ttl: '2h' },
  });
  const accessor = (await vault('GET', 'sys/auth')).data.data['userpass/'].accessor;

  // MFA comes before the accounts, so no account can ever sign in with a password alone.
  const listed = await vault('GET', 'identity/mfa/method/totp?list=true', undefined, [200, 404]);
  let method = Object.entries(listed.data.data?.key_info ?? {}).find(([, value]) => value.name === 'vault-admin-totp')?.[0];
  method ??= (
    await vault('POST', 'identity/mfa/method/totp', {
      method_name: 'vault-admin-totp',
      issuer: 'Restaurant Production Vault',
      period: 30,
      algorithm: 'SHA1',
      digits: 6,
      skew: 1,
      max_validation_attempts: 5,
    })
  ).data.data.method_id;
  await vault('POST', 'identity/mfa/login-enforcement/vault-admin-mfa', {
    mfa_method_ids: [method],
    auth_method_accessors: [accessor],
  });

  record.totp = {};
  for (const [name, user] of Object.entries(USERS)) {
    await vault('POST', `auth/userpass/users/${name}`, {
      password: record.passwords[name],
      token_policies: [user.policy],
      token_ttl: user.ttl,
      token_max_ttl: user.max,
      token_explicit_max_ttl: user.max,
      token_type: 'service',
    });
    await vault('POST', `identity/entity/name/${name}`, {});
    const entity = (await vault('GET', `identity/entity/name/${name}`)).data.data;
    if (!(entity.aliases ?? []).some((alias) => alias.mount_accessor === accessor && alias.name === name)) {
      await vault('POST', 'identity/entity-alias', { name, canonical_id: entity.id, mount_accessor: accessor });
    }
    const identity = { method_id: method, entity_id: entity.id };
    const generateKey = async () => (await vault('POST', 'identity/mfa/method/totp/admin-generate', identity)).data.data?.url;
    let url = await generateKey();
    if (!url) {
      // Vault shows a key only once. A key from an interrupted run was never handed out, so it is replaced.
      await vault('POST', 'identity/mfa/method/totp/admin-destroy', identity);
      url = await generateKey();
    }
    if (!/^otpauth:\/\/totp\//.test(url ?? '')) fail(`no MFA key was created for ${name}`);
    record.totp[name] = url;
  }
  saveRecord(record);
  step('accounts with individual MFA keys');
}

async function configureSecrets() {
  await mount('mounts', 'restaurant', 'kv', { description: 'Restaurant application secrets', options: { version: '2' } });
  // A new KV engine answers 400 until its upgrade to version 2 is finished.
  await until('KV engine ready', async () =>
    (await vault('POST', 'restaurant/config', { max_versions: 10, cas_required: true, delete_version_after: '0s' }, [200, 204, 400])).status !== 400);
  const current = await vault('GET', 'restaurant/metadata/database/migrator', undefined, [200, 404]);
  await vault('POST', 'restaurant/data/database/migrator', {
    options: { cas: current.status === 200 ? current.data.data.current_version : 0 },
    data: { username: 'restaurant_migrator', password: env.RX_MIGRATOR_PASSWORD },
  });
  step('migration credentials stored');
}

async function configureDatabase() {
  await mount('mounts', 'database', 'database', { description: 'Restaurant database credentials' });
  await vault('POST', 'database/config/restaurant-prod', {
    plugin_name: 'postgresql-database-plugin',
    allowed_roles: ['restaurant-app'],
    connection_url: `postgresql://{{username}}:{{password}}@${env.RX_DB_HOST}:5432/postgres?sslmode=verify-full&sslrootcert=/opt/vault/tls/rds-ca.pem`,
    username: 'restaurant_vault_rotator',
    password: env.RX_ROTATOR_PASSWORD,
    password_authentication: 'scram-sha-256',
    verify_connection: true,
  });
  await vault('POST', 'database/static-roles/restaurant-app', {
    db_name: 'restaurant-prod',
    username: 'restaurant_app',
    rotation_period: '24h',
    rotation_statements: ["SELECT vault_rotation.rotate_restaurant_app('{{password}}');"],
  });
  await vault('POST', 'database/rotate-role/restaurant-app');
  // From here on only Vault knows the password of its own database login.
  await vault('POST', 'database/rotate-root/restaurant-prod');
  const { data } = await vault('GET', 'database/static-creds/restaurant-app');
  if (data.data.username !== 'restaurant_app' || !data.data.password) fail('Vault returned no application credentials');
  step('database login rotated; application credentials are issued by Vault');
}

async function configureWorkloads() {
  await mount('auth', 'restaurant-eks', 'jwt', { description: 'Restaurant Kubernetes workloads' });
  await vault('POST', 'auth/restaurant-eks/config', {
    oidc_discovery_url: env.RX_ISSUER,
    bound_issuer: env.RX_ISSUER,
    jwt_supported_algs: ['RS256'],
  });
  const role = (name, limits) =>
    vault('POST', `auth/restaurant-eks/role/restaurant-${name}`, {
      role_type: 'jwt',
      user_claim: 'sub',
      bound_audiences: ['restaurant-vault'],
      bound_subject: `system:serviceaccount:restaurant-prod:restaurant-${name}`,
      token_policies: [`restaurant-${name}`],
      token_no_default_policy: true,
      ...limits,
    });
  await role('backend', { token_type: 'service', token_ttl: 600, token_max_ttl: 1800 });
  await role('migrator', { token_type: 'batch', token_ttl: 300, token_max_ttl: 300 });
  step('workload login bound to the new cluster');
}

async function setup() {
  let record = readRecord();
  const status = await sealStatus();
  if (status.initialized && !record) fail('this Vault was not initialized by this rebuild, or its encrypted record is missing');
  if (!status.initialized && record?.rootToken) fail('the encrypted record belongs to another Vault');
  if (!status.initialized) {
    record = { created: new Date().toISOString(), passwords: Object.fromEntries(Object.keys(USERS).map((name) => [name, generate()])) };
    saveRecord(record);
    await initialize(record);
  }
  await until('Vault active', async () => (await vault('GET', 'sys/health', undefined, [200, 429, 472, 473, 501, 503])).status === 200);

  if (!record.complete) {
    token = record.rootToken;
    if (!token) fail('the encrypted record is incomplete: remove this environment and build it again');
    const usable = (await vault('GET', 'auth/token/lookup-self', undefined, [200, 403])).status === 200;
    if (!usable && !record.configured) fail('the initial Vault token is no longer valid');
    if (!record.configured) {
      for (const name of ['RX_ROTATOR_PASSWORD', 'RX_MIGRATOR_PASSWORD']) secret(env[name] || fail(`${name} is missing`));
      await configureAudit();
      await configurePolicies();
      await configureUsers(record);
      await configureSecrets();
      await configureDatabase();
      await configureWorkloads();
      record.configured = true;
      saveRecord(record);
    }
    if (usable) {
      await vault('POST', 'auth/token/revoke-self');
      if ((await vault('GET', 'auth/token/lookup-self', undefined, [200, 403])).status !== 403) fail('the root token is still valid');
    }
    token = undefined;
    delete record.rootToken;
    record.complete = true;
    // The Tailscale address (100.64.0.0/10) is part of the server certificate.
    record.address = certificateNames.match(/\b100\.\d+\.\d+\.\d+\b/)?.[0] ?? null;
    saveRecord(record);
    step('root token revoked and removed');
  }
  shareAddress(record);
  console.log('RESTONEX-VAULT-SETUP-PASS');
}

async function check() {
  const record = readRecord();
  const status = await sealStatus();
  if (status.initialized && !record) fail('this Vault was not initialized by this rebuild, or its encrypted record is missing');
  writeFileSync(env.RX_STATUS_FILE, !status.initialized || !record.configured ? 'open' : record.complete ? 'complete' : 'configured');
  shareAddress(record);
}

function show() {
  const record = readRecord() ?? fail('no Vault record found');
  if (!record.complete) fail('the Vault setup is not finished');
  console.log(`Vault address (Tailscale): ${record.address ? `https://${record.address}:8200` : 'unknown'}`);
  for (const name of Object.keys(USERS)) {
    console.log(`\n${name}\n  Password: ${record.passwords[name]}\n  MFA key:  ${new URL(record.totp[name]).searchParams.get('secret')}`);
  }
  console.log(`\nRecovery keys (${record.recoveryThreshold} needed):`);
  for (const key of record.recoveryKeys) console.log(`  ${key}`);
}

try {
  if (!/^.{20,}$/.test(env.RX_PASSPHRASE ?? '')) fail('a passphrase with at least 20 characters is required');
  await (({ check, setup, show })[task] ?? (() => fail('unknown task')))();
} catch (error) {
  // Only own messages and connection error codes: other errors could quote data.
  console.error(`FAIL: ${error instanceof SetupError ? error.message : (error.code ?? 'unexpected error')}`);
  process.exitCode = 1;
}
