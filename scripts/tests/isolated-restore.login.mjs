// Used by isolated-restore.test.sh. Signs in with the displayed account data and uses the recovery keys, as an
// administrator would. Prints the application and the migration password for the following database checks.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';

const [, , base, port] = process.argv;
const ca = readFileSync(`${base}/server.crt`);
const shown = readFileSync(`${base}/shown.txt`, 'utf8');
const stop = (message) => {
  console.error(`FAIL: ${message}`);
  process.exit(1);
};
const call = (method, path, body, token) =>
  new Promise((resolve, reject) => {
    const headers = { 'Content-Type': 'application/json', ...(token ? { 'X-Vault-Token': token } : {}) };
    const req = request({ host: '127.0.0.1', port, ca, method, path: `/v1/${path}`, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, ...(text ? JSON.parse(text) : {}) }));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
const code = (key) => {
  const bits = [...key.replace(/=+$/, '')].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const mac = createHmac('sha1', Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)))).update(counter).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
};

const [, password, mfaKey] = shown.match(/vault-security-admin\r?\n\s+Password: (\S+)\r?\n\s+MFA key:\s+(\S+)/) ?? stop('no account data');
const keys = [...shown.slice(shown.indexOf('Recovery keys')).matchAll(/^\s+(\S{40,})\s*$/gm)].map((m) => m[1]);
if (keys.length !== 5) stop('not five recovery keys');

const login = await call('POST', 'auth/userpass/login/vault-security-admin', { password });
if (login.auth?.client_token || !login.auth?.mfa_requirement) stop('a password alone was enough');
const mfa = login.auth.mfa_requirement;
const method = Object.values(mfa.mfa_constraints)[0].any[0].id;
const wrong = await call('POST', 'sys/mfa/validate', { mfa_request_id: mfa.mfa_request_id, mfa_payload: { [method]: ['000000'] } });
if (wrong.auth?.client_token) stop('a wrong code was accepted');
const again = (await call('POST', 'auth/userpass/login/vault-security-admin', { password })).auth.mfa_requirement;
const signedIn = await call('POST', 'sys/mfa/validate', { mfa_request_id: again.mfa_request_id, mfa_payload: { [method]: [code(mfaKey)] } });
const token = signedIn.auth?.client_token ?? stop(`MFA login: HTTP ${signedIn.status} ${signedIn.errors}`);

const attempt = await call('POST', 'sys/generate-root/attempt', {}, token);
if (attempt.status !== 200) stop(`root generation: HTTP ${attempt.status} ${attempt.errors}`);
const { nonce, otp } = attempt;
let result;
for (const key of keys.slice(0, 3)) result = await call('POST', 'sys/generate-root/update', { key, nonce }, token);
if (!result.complete) stop(`three recovery keys were not enough: HTTP ${result.status} ${result.errors}`);
const mask = Buffer.from(otp);
const root = Buffer.from(result.encoded_token, 'base64').map((byte, i) => byte ^ mask[i]).toString();

const app = await call('GET', 'database/static-creds/restaurant-app', undefined, root);
const migrator = await call('GET', 'restaurant/data/database/migrator', undefined, root);
const audit = await call('GET', 'sys/audit', undefined, root);
if (!audit.data?.['file/']) stop('no audit log');
await call('POST', 'auth/token/revoke-self', {}, root);
console.log(`${app.data.password}\n${migrator.data.data.password}`);
