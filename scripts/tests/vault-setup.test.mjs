// Offline test of scripts/lib/vault-setup.mjs against a small fake Vault with real TLS. No real server is contacted.
// Run in Git Bash from the repository root: node scripts/tests/vault-setup.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The cases are independent, so each group runs in its own process with its own server and key folder.
const FAILURES = ['PUT sys/audit/file', 'POST identity/mfa/method/totp/admin-generate', 'POST restaurant/data/database/migrator', 'POST database/rotate-root/restaurant-prod', 'POST auth/restaurant-eks/role/restaurant-migrator', 'POST auth/token/revoke-self'];
const group = process.argv[2];
if (!group) {
  const names = ['complete', 'refuse', ...FAILURES];
  const codes = await Promise.all(names.map((name) => new Promise((resolve) => spawn(process.execPath, [process.argv[1], name], { stdio: 'inherit' }).on('close', resolve))));
  const passed = codes.filter((code) => code === 0).length;
  console.log(`${passed === names.length ? 'VAULT-SETUP-TEST-PASS' : 'VAULT-SETUP-TEST-FAIL'}: ${passed} of ${names.length} groups`);
  process.exit(passed === names.length ? 0 : 1);
}

const repo = process.cwd().replace(/\\/g, '/');
const work = mkdtempSync(join(tmpdir(), 'vault-setup-test-')).replace(/\\/g, '/');
mkdirSync(`${work}/gnupg`);

const certificate = (name) => {
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=test', '-addext',
    'subjectAltName=IP:127.0.0.1,IP:100.64.1.2', '-keyout', `${work}/${name}.key`, '-out', `${work}/${name}.crt`],
  { env: { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' } });
  assert.equal(made.status, 0, String(made.stderr));
};
certificate('server');
certificate('other');

let state;
const ROOT = 'hvs.root-token-marker';
const fresh = () => ({ initialized: false, root: null, calls: [], auth: {}, mounts: {}, audit: {}, policies: {}, entities: {}, users: {}, kv: 0, totp: null, keys: {}, enforced: false, failAt: null, kvWarm: 0, roles: {} });

function answer(method, path, body, token) {
  const s = state;
  s.calls.push(`${method} ${path}`);
  if (s.failAt === `${method} ${path}`) { s.failAt = null; return [500, { errors: [`broken, token ${token}, password ${body?.password ?? ''}`] }]; }
  if (path === 'sys/seal-status') return [200, { type: 'awskms', storage_type: 'raft', initialized: s.initialized }];
  if (path === 'sys/health') return [s.initialized ? 200 : 501, {}];
  if (path === 'sys/init') {
    assert.deepEqual(body, { recovery_shares: 5, recovery_threshold: 3 });
    s.initialized = true; s.root = ROOT;
    return [200, { root_token: ROOT, recovery_keys_base64: [1, 2, 3, 4, 5].map((i) => `recovery-marker-${i}`) }];
  }
  if (!s.root || token !== s.root) return [403, { errors: ['permission denied'] }];
  if (path === 'auth/token/lookup-self') return [200, {}];
  if (path === 'auth/token/revoke-self') { s.root = null; return [204]; }
  if (path === 'sys/audit') return [200, { data: s.audit }];
  if (path === 'sys/audit/file') { s.audit['file/'] = body; return [204]; }
  const listing = { 'sys/auth': s.auth, 'sys/mounts': s.mounts }[path];
  if (listing) return [200, { data: listing }];
  let m;
  if ((m = path.match(/^sys\/(auth|mounts)\/(.+)$/))) { const t = s[m[1]]; assert.ok(!t[`${m[2]}/`]); t[`${m[2]}/`] = { type: body.type, accessor: `acc-${m[2]}` }; return [204]; }
  if ((m = path.match(/^sys\/policies\/acl\/(.+)$/))) { assert.match(body.policy, /path "/); s.policies[m[1]] = body.policy; return [204]; }
  if (path === 'identity/mfa/method/totp' || path === 'identity/mfa/method/totp?list=true') {
    if (path.endsWith('list=true')) return s.totp ? [200, { data: { key_info: { [s.totp]: { name: 'vault-admin-totp' } } } }] : [404, { errors: [] }];
    s.totp = 'method-1'; return [200, { data: { method_id: s.totp } }];
  }
  if (path === 'identity/mfa/login-enforcement/vault-admin-mfa') { assert.deepEqual(body, { mfa_method_ids: ['method-1'], auth_method_accessors: ['acc-userpass'] }); s.enforced = true; return [204]; }
  if ((m = path.match(/^auth\/userpass\/users\/(.+)$/))) { assert.ok(s.enforced, 'MFA must exist before any account'); s.users[m[1]] = body; return [204]; }
  if ((m = path.match(/^identity\/entity\/name\/(.+)$/))) { s.entities[m[1]] ??= { id: `id-${m[1]}`, aliases: [] }; return method === 'GET' ? [200, { data: s.entities[m[1]] }] : [204]; }
  if (path === 'identity/entity-alias') { const e = Object.values(s.entities).find((x) => x.id === body.canonical_id); assert.equal(e.aliases.length, 0); e.aliases.push({ name: body.name, mount_accessor: body.mount_accessor }); return [200, {}]; }
  if (path.endsWith('totp/admin-generate')) {
    if (s.keys[body.entity_id]) return [200, { warnings: ['exists'], data: null }];
    const key = (s.keys[body.entity_id] = `KEY${s.calls.length}`);
    return [200, { data: { url: `otpauth://totp/Vault:x?secret=${key}&issuer=Vault` } }];
  }
  if (path.endsWith('totp/admin-destroy')) { delete s.keys[body.entity_id]; return [204]; }
  if (path === 'restaurant/config') return s.kvWarm++ < 1 ? [400, { errors: ['upgrading'] }] : [204];
  if (path === 'restaurant/metadata/database/migrator') return s.kv ? [200, { data: { current_version: s.kv } }] : [404, { errors: [] }];
  if (path === 'restaurant/data/database/migrator') { assert.equal(body.options.cas, s.kv); s.kv++; s.migrator = body.data; return [200, {}]; }
  if (path === 'database/config/restaurant-prod') { assert.match(body.connection_url, /sslmode=verify-full/); assert.ok(!body.connection_url.includes(body.password)); s.db = body; return [204]; }
  if (path === 'database/static-roles/restaurant-app') { assert.match(body.rotation_statements[0], /rotate_restaurant_app/); return [204]; }
  if (path === 'database/rotate-role/restaurant-app' || path === 'database/rotate-root/restaurant-prod') return [204];
  if (path === 'database/static-creds/restaurant-app') return [200, { data: { username: 'restaurant_app', password: 'issued-marker' } }];
  if (path === 'auth/restaurant-eks/config') { s.issuer = body.bound_issuer; return [204]; }
  if ((m = path.match(/^auth\/restaurant-eks\/role\/(.+)$/))) { s.roles[m[1]] = body; return [204]; }
  return [404, { errors: [`unknown path ${path}`] }];
}

const server = createServer({ key: readFileSync(`${work}/server.key`), cert: readFileSync(`${work}/server.crt`) }, (req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let result;
    try { result = answer(req.method, req.url.replace('/v1/', ''), raw ? JSON.parse(raw) : undefined, req.headers['x-vault-token']); }
    catch (error) { console.error(error.message); result = [500, { errors: ['fake vault assertion'] }]; }
    res.writeHead(result[0], { 'Content-Type': 'application/json' });
    res.end(result[1] ? JSON.stringify(result[1]) : undefined);
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const PASS = 'correct horse battery staple';
const run = (task, extra = {}) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [`${repo}/scripts/lib/vault-setup.mjs`], {
      env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, GNUPGHOME: `${work}/gnupg`, RX_PASSPHRASE: PASS, RX_RECORD: `${work}/record.gpg`, RX_REPO: repo,
        RX_VAULT_TASK: task, RX_VAULT_PORT: String(server.address().port), RX_VAULT_CA: `${work}/server.crt`, RX_VAULT_DELAY: '20', RX_STATUS_FILE: `${work}/status`,
        RX_ROTATOR_PASSWORD: 'rotator-marker', RX_MIGRATOR_PASSWORD: 'migrator-marker', RX_DB_HOST: 'db.example', RX_ISSUER: 'https://issuer.example', ...extra },
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('close', (code) => resolve({ code, output }));
  });
const test = async (name, body) => { rmSync(`${work}/record.gpg`, { force: true }); state = fresh(); await body(); console.log(`ok - ${name}`); };
const noSecrets = (text) => assert.doesNotMatch(text, /marker|KEY\d|otpauth/);

let failed = false;
try {
  if (group === 'complete') await test('configures a new Vault completely, without printing a secret', async () => {
    const result = await run('setup');
    assert.equal(result.code, 0, result.output);
    noSecrets(result.output);
    assert.equal(state.root, null);
    assert.ok(state.calls.indexOf('PUT sys/audit/file') < state.calls.indexOf('PUT sys/policies/acl/vault-admin'));
    assert.equal(Object.keys(state.policies).length, 6);
    assert.deepEqual(Object.keys(state.users), ['vault-admin', 'vault-security-admin', 'mahnoor']);
    assert.equal(new Set(Object.values(state.users).map((u) => u.password)).size, 3);
    assert.deepEqual(state.users.mahnoor.token_policies, ['restaurant-developer']);
    assert.deepEqual(state.migrator, { username: 'restaurant_migrator', password: 'migrator-marker' });
    assert.equal(state.issuer, 'https://issuer.example');
    assert.equal(state.roles['restaurant-backend'].bound_subject, 'system:serviceaccount:restaurant-prod:restaurant-backend');
    assert.equal(state.roles['restaurant-migrator'].token_type, 'batch');
    assert.ok(Object.values(state.roles).every((r) => r.token_no_default_policy && r.bound_audiences[0] === 'restaurant-vault'));
    assert.doesNotMatch(readFileSync(`${work}/record.gpg`, 'latin1'), /marker/);
    await run('check', { RX_ADDRESS_FILE: `${work}/address` });
    assert.equal(readFileSync(`${work}/status`, 'utf8'), 'complete');
    assert.equal(readFileSync(`${work}/address`, 'utf8'), '100.64.1.2');
    const shown = await run('show', { RX_VAULT_PORT: '', RX_VAULT_CA: '' });
    assert.equal(shown.code, 0, shown.output);
    assert.match(shown.output, /https:\/\/100\.64\.1\.2:8200/);
    assert.match(shown.output, /recovery-marker-5/);
    assert.ok(shown.output.includes(state.users['vault-admin'].password));
    assert.doesNotMatch(shown.output, /root-token/);
    const before = state.calls.length;
    assert.equal((await run('setup')).code, 0);
    assert.ok(state.calls.slice(before).every((c) => c.startsWith('GET ')), 'a second run must only read');
  });

  for (const call of FAILURES.filter((name) => name === group)) {
    await test(`continues after a failure of ${call}`, async () => {
      state.failAt = call;
      const broken = await run('setup');
      assert.equal(broken.code, 1);
      assert.equal(state.failAt, null, 'the setup never made this call');
      noSecrets(broken.output);
      await run('check');
      assert.equal(readFileSync(`${work}/status`, 'utf8'), call.endsWith('revoke-self') ? 'configured' : 'open');
      const again = await run('setup', call.endsWith('revoke-self') ? { RX_ROTATOR_PASSWORD: '', RX_MIGRATOR_PASSWORD: '' } : {});
      assert.equal(again.code, 0, again.output);
      assert.equal(state.root, null);
      assert.equal(Object.keys(state.keys).length, 3);
    });
  }

  if (group === 'refuse') await test('refuses a Vault that it did not initialize', async () => {
    state.initialized = true;
    const result = await run('setup');
    assert.equal(result.code, 1);
    assert.match(result.output, /not initialized by this rebuild/);
  });
  if (group === 'refuse') await test('refuses a wrong passphrase and a wrong certificate authority', async () => {
    assert.equal((await run('setup')).code, 0);
    assert.match((await run('show', { RX_PASSPHRASE: 'another long wrong passphrase' })).output, /check the passphrase/);
    const before = state.calls.length;
    const wrong = await run('check', { RX_VAULT_CA: `${work}/other.crt` });
    assert.equal(wrong.code, 1);
    assert.equal(state.calls.length, before);
  });
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  server.close();
  spawnSync('gpgconf', ['--homedir', `${work}/gnupg`.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`), '--kill', 'all']);
  if (existsSync(work)) rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(failed ? 1 : 0);
