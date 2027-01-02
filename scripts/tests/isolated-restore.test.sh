#!/usr/bin/env bash
# Integration test with a real PostgreSQL 17 and a real Vault 2.2.3 in temporary containers, with invented data only.
# It contacts no project resource. Existing containers, volumes and databases are not touched.
# Needs a running Docker and the local images postgres:17 and hashicorp/vault:2.2.3.
# Run in Git Bash from the repository root: bash scripts/tests/isolated-restore.test.sh
set -Eeuo pipefail
umask 077
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'

repo=$(cygpath -m "$PWD")
id="restonex-test-$$-$RANDOM"
base=$(mktemp -d)
host=test-db.rds.amazonaws.com
proxy=''
cleanup() {
  status=$?
  [ -z "$proxy" ] || kill "$proxy" 2>/dev/null || true
  for name in source target seal vault; do docker rm -f -v "$id-$name" >/dev/null 2>&1 || true; done
  docker network rm "$id" >/dev/null 2>&1 || true
  for home in "$base"/*/gnupg; do [ ! -d "$home" ] || gpgconf --homedir "$home" --kill all 2>/dev/null || true; done
  rm -rf "${base:?}"
  [ -z "$(docker ps -aq --filter "name=$id")" ] || { echo "FAIL: containers named $id-* remain"; status=1; }
  exit "$status"
}
trap cleanup EXIT
ok() { echo "ok - $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
trap 'echo "FAIL: line $LINENO" >&2' ERR
wait_for() { # wait_for WHAT COMMAND...
  local what=$1 end=$((SECONDS + 60)); shift
  until "$@" >/dev/null 2>&1; do [ "$SECONDS" -lt "$end" ] || fail "timeout: $what"; sleep 0.3; done
}

export pg_bin='/c/Program Files/PostgreSQL/17/bin'
passphrase='invented passphrase for the test'
admin=$(openssl rand -hex 24)
rotator=$(openssl rand -hex 24)
migrator=$(openssl rand -hex 24)

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=test -addext "subjectAltName=DNS:$host,IP:127.0.0.1,IP:100.64.1.2" \
  -keyout "$(cygpath -m "$base/server.key")" -out "$(cygpath -m "$base/server.crt")" 2>/dev/null
docker network create "$id" >/dev/null

# An administrator without superuser rights, as in RDS, and TLS with a verified host name.
start_database() {
  local name="$id-$1"; shift
  docker run -d --name "$name" --network "$id" "$@" --env "POSTGRES_PASSWORD=$(openssl rand -hex 16)" --publish 127.0.0.1::5432 \
    --tmpfs /var/lib/postgresql/data --memory 1g postgres:17 >/dev/null
  wait_for "database $name" docker exec "$name" pg_isready -q -h 127.0.0.1
  docker exec -i "$name" sh -c 'umask 077; cat >/tmp/k; chown postgres /tmp/k' <"$base/server.key"
  docker exec -i "$name" sh -c 'cat >/tmp/c; chown postgres /tmp/c' <"$base/server.crt"
  docker exec -i "$name" psql -q -U postgres -v ON_ERROR_STOP=1 >/dev/null <<SQL
ALTER SYSTEM SET ssl_cert_file = '/tmp/c'; ALTER SYSTEM SET ssl_key_file = '/tmp/k'; ALTER SYSTEM SET ssl = on;
SELECT pg_reload_conf();
CREATE ROLE restaurant_admin LOGIN CREATEROLE CREATEDB PASSWORD '$admin';
ALTER DATABASE postgres OWNER TO restaurant_admin;
CREATE DATABASE restaurant_prod OWNER restaurant_admin;
SQL
}
port_of() { docker port "$id-$1" "$2/tcp" | tr -d '\r' | sed 's/.*://'; }

# Runs the real worker in its own private folder.
worker() {
  local folder="$base/$1" port=$2 mode=$3 restore=$4
  mkdir -p "$folder"
  cp "$base/server.crt" "$folder/rds-ca.crt"
  RX_MODE=$mode RX_PASSPHRASE=$passphrase RX_WORK=$(cygpath -m "$folder") RX_DEST=$(cygpath -m "$base/backup") RX_REPO=$repo \
    RX_PG_BIN='C:/Program Files/PostgreSQL/17/bin' RX_DB_HOST=$host RX_DB_PORT=$port RX_ADMIN_USER=restaurant_admin RX_ADMIN_PASSWORD=$admin \
    RX_ROTATOR_PASSWORD=$rotator RX_MIGRATOR_PASSWORD=$migrator RX_RESTORE_DATA=$restore bash "$base/worker.sh"
}
sql() { # sql CONTAINER_PORT ROLE PASSWORD DATABASE [psql arguments]
  local port=$1 role=$2 password=$3 database=$4; shift 4
  PGPASSWORD=$password PGSSLMODE=verify-full PGSSLROOTCERT=$(cygpath -m "$base/server.crt") PGHOSTADDR=127.0.0.1 \
    "$pg_bin/psql.exe" -X -q -A -t -v ON_ERROR_STOP=1 -h "$host" -p "$port" -U "$role" -d "$database" "$@" | tr -d '\r'
}
tr -d '\r' <scripts/lib/offline-backup.sh >"$base/worker.sh"

start_database source &
start_database target --network-alias "$host" &
wait %1; wait %2
source_port=$(port_of source 5432)
target_port=$(port_of target 5432)

# --- Source: roles by the real provisioning, schema by the real migrations, invented rows ---
worker source "$source_port" provision-database false >/dev/null
sql "$source_port" restaurant_migrator "$migrator" restaurant_prod >/dev/null <<'SQL'
CREATE TABLE _prisma_migrations (id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL, finished_at timestamptz,
  migration_name varchar(255) NOT NULL, logs text, rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(),
  applied_steps_count integer NOT NULL DEFAULT 0);
SQL
for folder in backend/prisma/migrations/*/; do
  name=$(basename "$folder")
  sql "$source_port" restaurant_migrator "$migrator" restaurant_prod -f "$(cygpath -m "$folder/migration.sql")" >/dev/null
  sql "$source_port" restaurant_migrator "$migrator" restaurant_prod \
    -c "INSERT INTO _prisma_migrations VALUES (gen_random_uuid(), repeat('a', 64), now(), '$name', NULL, NULL, now(), 1)"
done
sql "$source_port" restaurant_migrator "$migrator" restaurant_prod -f "$repo/scripts/tests/isolated-restore.fixture.sql" >/dev/null
ok "source database: real provisioning, 8 real migrations, invented orders and payments"

# The real backup function, including the shared snapshot.
mkdir -p "$base/backup/database" "$base/dump"
cp "$base/server.crt" "$base/dump/rds-ca.crt"
(
  export RX_MODE=library RX_PASSPHRASE=$passphrase RX_SRC_PASSWORD=$migrator RX_WORK=$(cygpath -m "$base/dump") RX_DEST=$(cygpath -m "$base/backup")
  export RX_PG_BIN='C:/Program Files/PostgreSQL/17/bin' RX_DB_HOST=$host RX_DB_PORT=$source_port RX_DB_NAME=restaurant_prod RX_DB_USER=restaurant_migrator RX_MIGRATIONS=8
  . "$base/worker.sh"
  trap - EXIT
  backup_database >/dev/null
  gpgconf --kill all
)
ok "encrypted backup by the real backup function"

# --- Target ---
output=$(worker first "$target_port" provision-database true)
grep -q 'match the backup' <<<"$output" || fail "the restore was not verified"
ok "restored into an empty database: every fingerprint matches"
output=$(worker second "$target_port" provision-database true)
grep -q 'match the backup' <<<"$output" || fail "the second run failed"
ok "a second run changes nothing and succeeds"
[ "$(sql "$target_port" restaurant_migrator "$migrator" restaurant_prod -c 'SELECT count(*) || sum(total_amount)::text FROM payments')" = 2950.00 ] || fail "payment totals"
sql "$target_port" restaurant_migrator "$migrator" restaurant_prod -c "UPDATE menu_items SET price = price + 1" >/dev/null
if output=$(worker changed "$target_port" provision-database true 2>&1); then fail "changed data was accepted"; fi
grep -qx 'table:menu_items' <<<"$output" || fail "the changed table was not named: $output"
ok "changed data is refused and named"
sql "$target_port" restaurant_migrator "$migrator" restaurant_prod -c "UPDATE menu_items SET price = price - 1" >/dev/null

# --- Real Vault. Its seal uses a second temporary Vault, because KMS is not available here ---
seal_token=$(openssl rand -hex 16)
docker run -d --name "$id-seal" --network "$id" --network-alias seal --cap-add IPC_LOCK --env "VAULT_DEV_ROOT_TOKEN_ID=$seal_token" --env VAULT_DEV_LISTEN_ADDRESS=0.0.0.0:8200 \
  hashicorp/vault:2.2.3 server -dev >/dev/null
in_seal() { docker exec --env VAULT_ADDR=http://127.0.0.1:8200 --env "VAULT_TOKEN=$seal_token" "$id-seal" vault "$@" >/dev/null 2>&1; }
wait_for "seal Vault" in_seal secrets enable transit
in_seal write -f transit/keys/unseal
config=$(cat <<HCL
disable_mlock = true
api_addr = "http://127.0.0.1:8200"
cluster_addr = "http://127.0.0.1:8201"
storage "raft" {
  path = "/data"
  node_id = "test"
}
listener "tcp" {
  address = "0.0.0.0:8200"
  tls_disable = true
}
seal "transit" {
  address = "http://seal:8200"
  key_name = "unseal"
  mount_path = "transit/"
  disable_renewal = "true"
  token = "$seal_token"
}
HCL
)
docker run -d --name "$id-vault" --network "$id" --cap-add IPC_LOCK --publish 127.0.0.1::8200 --user root --entrypoint sh --env "CONFIG=$config" hashicorp/vault:2.2.3 \
  -c 'mkdir -p /data /var/log/vault /opt/vault/tls && printf "%s" "$CONFIG" >/tmp/test.hcl && sleep 1 && while [ ! -s /opt/vault/tls/rds-ca.pem ]; do sleep 0.2; done; exec vault server -config=/tmp/test.hcl' >/dev/null
docker exec -i "$id-vault" sh -c 'mkdir -p /opt/vault/tls; cat >/opt/vault/tls/rds-ca.pem' <"$base/server.crt"

# TLS in front of Vault, as on the real server. Only the seal name is changed, so that the real check is used.
cat >"$base/proxy.mjs" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';
const [, , base, port] = process.argv;
const server = createServer({ key: readFileSync(`${base}/server.key`), cert: readFileSync(`${base}/server.crt`) }, (req, res) => {
  const out = request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers }, (answer) => {
    const parts = [];
    answer.on('data', (d) => parts.push(d));
    answer.on('end', () => {
      let body = Buffer.concat(parts).toString();
      if (req.url === '/v1/sys/seal-status') body = body.replace('"type":"transit"', '"type":"awskms"');
      if (answer.statusCode >= 400 && process.env.DEBUG) console.error(req.method, req.url, answer.statusCode, body);
      res.writeHead(answer.statusCode, { 'Content-Type': 'application/json' });
      res.end(body);
    });
  });
  out.on('error', () => { res.writeHead(503); res.end('{}'); });
  req.pipe(out);
});
server.listen(0, '127.0.0.1', () => writeFileSync(`${base}/proxy.port`, String(server.address().port)));
JS
node "$(cygpath -m "$base/proxy.mjs")" "$(cygpath -m "$base")" "$(port_of vault 8200)" &
proxy=$!
wait_for "TLS proxy" test -s "$base/proxy.port"
proxy_port=$(cat "$base/proxy.port")

vault_step() { # the issuer is a public one, because Vault reads its discovery document
  mkdir -p "$base/vault-work"
  RX_MODE=vault-setup RX_VAULT_TASK=$1 RX_PASSPHRASE=$passphrase RX_WORK=$(cygpath -m "$base/vault-work") RX_DEST=$(cygpath -m "$base/backup") RX_REPO=$repo \
    RX_RECORD=$(cygpath -m "$base/backup/vault-record.json.gpg") RX_VAULT_PORT=$proxy_port RX_VAULT_CA=$(cygpath -m "$base/server.crt") \
    RX_STATUS_FILE=$(cygpath -m "$base/status") RX_ROTATOR_PASSWORD=$rotator RX_MIGRATOR_PASSWORD=$migrator RX_DB_HOST=$host \
    RX_ISSUER=https://token.actions.githubusercontent.com bash "$base/worker.sh"
}
vault_answers() { curl -s --cacert "$(cygpath -m "$base/server.crt")" --ssl-no-revoke "https://127.0.0.1:$proxy_port/v1/sys/seal-status" | grep -q awskms; }
wait_for "Vault" vault_answers
vault_step setup
vault_step check >/dev/null
[ "$(cat "$base/status")" = complete ] || fail "the Vault setup is not complete"
output=$(vault_step setup)
grep -q RESTONEX-VAULT-SETUP-PASS <<<"$output" || fail "the second Vault run failed"
ok "real Vault: initialized, configured and root token revoked; a second run succeeds"

RX_MODE=save-vault-ca RX_PASSPHRASE=$passphrase RX_WORK=$(cygpath -m "$base/vault-work") RX_DEST=$(cygpath -m "$base/backup") \
  RX_CA_PASSPHRASE=invented-ca-passphrase RX_CA_KEY='ENCRYPTED invented' bash "$base/worker.sh" >/dev/null
vault_step show >"$base/shown.txt"
grep -A1 'certificate authority:' "$base/shown.txt" | grep -q invented-ca-passphrase || fail "the passphrase of the certificate authority is not shown"
node scripts/tests/isolated-restore.login.mjs "$(cygpath -m "$base")" "$proxy_port" >"$base/credentials"
ok "real Vault: a password alone is not enough, the MFA key works, 3 recovery keys work"
app=$(sed -n 1p "$base/credentials")
new_migrator=$(sed -n 2p "$base/credentials")
[ "$new_migrator" = "$migrator" ] || fail "the stored migration password is different"
[ "$(sql "$target_port" restaurant_app "$app" restaurant_prod -c 'SELECT count(*) FROM orders')" = 3 ] || fail "the application login"
if sql "$target_port" restaurant_app "$app" restaurant_prod -c 'DELETE FROM payments' >/dev/null 2>&1; then fail "the application may delete payments"; fi
if sql "$target_port" restaurant_vault_rotator "$rotator" postgres -c 'SELECT 1' >/dev/null 2>&1; then fail "the first Vault database password still works"; fi
ok "application login issued by Vault works with least privilege; the first rotator password is invalid"
echo "ISOLATED-RESTORE-TEST-PASS"
