#!/usr/bin/env bash
# Encrypted offline backup and restore worker. Started only by scripts/restonex.ps1, which supplies RX_* variables.
# The backup modes only read production. Plaintext is streamed straight into GPG (AES-256) and never stored,
# except a small comparison file in the private work directory, which is removed afterwards.
set -Eeuo pipefail
umask 077

# Keep secrets as shell variables only, so child processes do not inherit them.
passphrase=$RX_PASSPHRASE
src_password=${RX_SRC_PASSWORD:-}
admin_password=${RX_ADMIN_PASSWORD:-} rotator_password=${RX_ROTATOR_PASSWORD:-} migrator_password=${RX_MIGRATOR_PASSWORD:-}
ca_passphrase=${RX_CA_PASSPHRASE:-} ca_key=${RX_CA_KEY:-}
unset RX_PASSPHRASE RX_SRC_PASSWORD RX_ADMIN_PASSWORD RX_ROTATOR_PASSWORD RX_MIGRATOR_PASSWORD RX_CA_PASSPHRASE RX_CA_KEY
loc_password=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')

# Windows programs receive arguments unchanged.
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' AWS_PAGER=''

work=$(cygpath -u "$RX_WORK")
dest=$(cygpath -u "$RX_DEST")
pg_bin=$(cygpath -u "${RX_PG_BIN:-.}")
export GNUPGHOME="$work/gnupg"
mkdir -p "$GNUPGHOME" "$dest"

restore_container=''
restore_port=''
n8n_stopped=0

die() {
  echo "FAIL: $*" >&2
  exit 1
}

encrypt() {
  gpg --batch --quiet --no-symkey-cache --pinentry-mode loopback --passphrase-fd 9 \
    --symmetric --cipher-algo AES256 --s2k-digest-algo SHA512 --s2k-count 65011712 \
    --compress-algo none --output "$1" 9<<<"$passphrase"
}

decrypt() {
  gpg --batch --quiet --no-symkey-cache --pinentry-mode loopback --passphrase-fd 9 \
    --decrypt "$1" 9<<<"$passphrase"
}

# The subshells keep passwords out of every command line.
source_pg() (
  export PGPASSWORD=$src_password PGHOST=$RX_DB_HOST PGHOSTADDR=127.0.0.1 PGPORT=$RX_DB_PORT \
    PGUSER=$RX_DB_USER PGDATABASE=$RX_DB_NAME PGSSLMODE=verify-full \
    PGSSLROOTCERT="$RX_WORK/rds-ca.crt" PGCONNECT_TIMEOUT=15
  tool=$1
  shift
  exec "$pg_bin/$tool" "$@"
)

local_pg() (
  export PGPASSWORD=$loc_password PGHOST=127.0.0.1 PGPORT=$restore_port PGUSER=postgres PGCONNECT_TIMEOUT=15
  unset PGHOSTADDR PGSSLMODE PGSSLROOTCERT PGSERVICE
  tool=$1
  shift
  exec "$pg_bin/$tool" "$@"
)

remove_restore_server() {
  [ -n "$restore_container" ] || return 0
  if ! docker rm -f "$restore_container" >/dev/null; then
    echo "FAIL: remove the container $restore_container manually; it contains production data" >&2
    return 1
  fi
  restore_container=''
  echo "Temporary restore container removed"
}

start_n8n() {
  [ "$n8n_stopped" = 1 ] || return 0
  if ! docker start "$RX_N8N_CONTAINER" >/dev/null; then
    echo "FAIL: start the container $RX_N8N_CONTAINER manually; security alert emails are paused" >&2
    return 1
  fi
  n8n_stopped=0
  echo "n8n started again"
}

cleanup() {
  status=$?
  trap - EXIT
  set +e
  remove_restore_server || status=1
  start_n8n || status=1
  if [ "$status" -ne 0 ] && [ -s "$work/source-psql.err" ]; then
    cat "$work/source-psql.err" >&2
  fi
  gpgconf --kill all >/dev/null 2>&1
  exit "$status"
}
trap cleanup EXIT

# Order-independent fingerprint of data, structure, ownership and privileges.
facts_sql() {
  cat <<'SQL'
SET TimeZone = 'UTC';
SET DateStyle = 'ISO, YMD';
SET extra_float_digits = 1;
SET bytea_output = 'hex';
SET search_path = pg_catalog;
SELECT format(
  'SELECT %L || count(*) || '':'' || coalesce(md5(string_agg(md5(t::text), '''' ORDER BY md5(t::text) COLLATE "C")), ''empty'') FROM public.%I AS t',
  'table:' || c.relname || '=', c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
ORDER BY c.relname COLLATE "C" \gexec
SELECT 'payments_total=' || coalesce(sum(total_amount), 0) FROM public.payments;
SELECT 'migrations=' || count(*) FROM public._prisma_migrations
WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
SELECT 'migrations_unfinished=' || count(*) FROM public._prisma_migrations
WHERE finished_at IS NULL AND rolled_back_at IS NULL;
SELECT 'order_sequence_ok=' || (s.last_value >= coalesce((SELECT max(order_number) FROM public.orders), 0))
FROM public.orders_order_number_seq s;
SELECT 'constraints=' || count(*) || ':' || md5(coalesce(string_agg(d, E'\n' ORDER BY d COLLATE "C"), ''))
FROM (SELECT concat_ws('|', conrelid::regclass, conname, convalidated, pg_get_constraintdef(c.oid)) AS d
      FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public') q;
SELECT 'indexes=' || count(*) || ':' || md5(coalesce(string_agg(indexdef, E'\n' ORDER BY indexdef COLLATE "C"), ''))
FROM pg_indexes WHERE schemaname = 'public';
SELECT 'columns=' || count(*) || ':' || md5(coalesce(string_agg(d, E'\n' ORDER BY d COLLATE "C"), ''))
FROM (SELECT concat_ws('|', a.attrelid::regclass, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
                       pg_get_expr(ad.adbin, ad.adrelid)) AS d
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped) q;
SELECT 'routines=' || count(*) || ':' || md5(coalesce(string_agg(d, E'\n' ORDER BY d COLLATE "C"), ''))
FROM (SELECT pg_get_functiondef(p.oid) AS d FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')) q;
SELECT 'triggers=' || count(*) || ':' || md5(coalesce(string_agg(d, E'\n' ORDER BY d COLLATE "C"), ''))
FROM (SELECT pg_get_triggerdef(t.oid) AS d FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND NOT t.tgisinternal) q;
SELECT 'privileges=' || count(*) || ':' || md5(coalesce(string_agg(d, E'\n' ORDER BY d COLLATE "C"), ''))
FROM (
  SELECT concat_ws('|', o.kind, o.name, pg_get_userbyid(o.owner),
                   CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,
                   x.privilege_type, x.is_grantable) AS d
  FROM (
    SELECT 'relation' AS kind, c.relname::text AS name, c.relowner AS owner,
           coalesce(c.relacl, acldefault(CASE c.relkind WHEN 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner)) AS acl
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'S', 'v', 'm')
    UNION ALL
    SELECT 'column', c.relname || '.' || a.attname, c.relowner, a.attacl
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND a.attacl IS NOT NULL
    UNION ALL
    SELECT 'routine', p.oid::regprocedure::text, p.proowner, coalesce(p.proacl, acldefault('f', p.proowner))
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'
    UNION ALL
    SELECT 'schema', nspname::text, nspowner, coalesce(nspacl, acldefault('n', nspowner))
    FROM pg_namespace WHERE nspname = 'public'
    UNION ALL
    SELECT 'default-' || d.defaclobjtype::text, coalesce(n.nspname::text, '*'), d.defaclrole, d.defaclacl
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
  ) o CROSS JOIN LATERAL aclexplode(o.acl) x
) q;
SQL
}

wait_for_file() {
  local deadline=$((SECONDS + $2))
  while [ ! -s "$1" ]; do
    kill -0 "$source_pid" 2>/dev/null || die "production database session ended early"
    [ "$SECONDS" -lt "$deadline" ] || die "production database query timed out"
    sleep 0.2
  done
}

backup_database() {
  echo "Database: consistent encrypted dump"
  cd "$work"

  # One read-only snapshot is shared by the fingerprint and pg_dump, so live orders cannot cause a mismatch.
  exec 7> >(source_pg psql -X -q -A -t -v ON_ERROR_STOP=1 >/dev/null 2>"$work/source-psql.err")
  source_pid=$!
  {
    echo 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;'
    echo "SELECT pg_export_snapshot() \\g snapshot.txt"
    echo '\o source-facts.txt'
    facts_sql
    echo '\o'
    echo "SELECT 'done' \\g source-facts.done"
  } >&7

  wait_for_file snapshot.txt 60
  wait_for_file source-facts.done 300
  snapshot=$(tr -d '\r\n' <snapshot.txt)
  [[ $snapshot =~ ^[0-9A-F]+-[0-9A-F]+-[0-9]+$ ]] || die "unexpected database snapshot identifier"

  source_pg pg_dump --format=custom --no-password "--snapshot=$snapshot" | encrypt "$dest/database/restaurant_prod.dump.gpg"

  printf '%s\n' 'COMMIT;' '\q' >&7
  exec 7>&-
  wait "$source_pid" || die "production database session failed"

  tr -d '\r' <source-facts.txt >source.facts
  grep -qx "migrations=$RX_MIGRATIONS" source.facts || die "unexpected production migration count"
  grep -qx 'migrations_unfinished=0' source.facts || die "production has unfinished migrations"
  encrypt "$dest/database/source-facts.txt.gpg" <source.facts
}

# The restored copy lives only in the memory of a temporary container reachable from this computer alone.
start_restore_server() {
  local deadline=$((SECONDS + 60))
  restore_container=$(POSTGRES_PASSWORD=$loc_password docker run -d --env POSTGRES_PASSWORD \
    --publish 127.0.0.1::5432 --tmpfs /var/lib/postgresql/data --memory 1g "$RX_RESTORE_IMAGE" | tr -d '\r')
  restore_port=$(docker port "$restore_container" 5432/tcp | tr -d '\r')
  [[ $restore_port =~ ^127\.0\.0\.1:[0-9]+$ ]] || die "the restore server is not limited to this computer"
  restore_port=${restore_port##*:}
  until docker exec "$restore_container" pg_isready -q -h 127.0.0.1; do
    [ "$SECONDS" -lt "$deadline" ] || die "the temporary restore server did not start"
    sleep 0.5
  done
}

test_restore() {
  echo "Database: decrypting and restoring into a temporary container"
  cd "$work"
  start_restore_server

  # Role names are needed for ownership and grants; they cannot log in.
  local_pg psql -X -q -d postgres -v ON_ERROR_STOP=1 \
    -c 'CREATE ROLE restaurant_migrator NOLOGIN' -c 'CREATE ROLE restaurant_app NOLOGIN' \
    -c "CREATE DATABASE restore_test OWNER restaurant_migrator TEMPLATE template0 ENCODING 'UTF8'"

  decrypt "$dest/database/restaurant_prod.dump.gpg" |
    local_pg pg_restore --exit-on-error --no-password --dbname=restore_test

  facts_sql | local_pg psql -X -q -A -t -v ON_ERROR_STOP=1 -d restore_test | tr -d '\r' >restored.facts

  if ! cmp -s source.facts restored.facts; then
    echo "Different checks:" >&2
    { diff source.facts restored.facts || true; } | sed -n 's/^[<>] \([^=]*\)=.*/\1/p' | sort -u >&2
    die "restored database does not match production"
  fi
  grep -qx 'order_sequence_ok=true' restored.facts || die "order number sequence is behind existing orders"
  echo "PASS: restored data, structure, migrations and privileges match production"
  remove_restore_server
}

backup_s3() {
  cd "$work"
  : >s3-index.tsv
  local number=0 bucket key size file actual
  for bucket in $RX_BUCKETS; do
    aws s3api list-objects-v2 --region "$RX_REGION" --bucket "$bucket" \
      --query 'Contents[].[Key,Size]' --output text | tr -d '\r' >objects.tsv
    while IFS=$'\t' read -r key size; do
      [ -n "$key" ] && [ "$key" != None ] || continue
      number=$((number + 1))
      file=$(printf 's3/%05d.gpg' "$number")
      aws s3 cp --region "$RX_REGION" --only-show-errors "s3://$bucket/$key" - </dev/null | encrypt "$dest/$file"
      actual=$(decrypt "$dest/$file" | wc -c | tr -d ' ')
      [ "$actual" = "$size" ] || die "S3 object size mismatch in $bucket"
      printf '%s\t%s\t%s\t%s\n' "$file" "$bucket" "$key" "$size" >>s3-index.tsv
    done <objects.tsv
  done
  encrypt "$dest/s3/index.tsv.gpg" <s3-index.tsv
  echo "PASS: $number S3 objects encrypted and verified"
}

# Reads the whole decrypted state: stopping early would break the GPG pipe and could hide a truncated file.
# Only a fixed message is printed, because a JSON parser error can quote part of the state.
validate_state() {
  node -e '
    const fail = () => { console.error("state validation failed"); process.exit(1); };
    const chunks = [];
    process.stdin.on("error", fail).on("data", (c) => chunks.push(c)).on("end", () => {
      try {
        const s = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (s.version !== 4 || !Number.isInteger(s.serial) || typeof s.lineage !== "string" || !s.lineage ||
            !Array.isArray(s.resources) || (s.resources.length === 0 && process.argv[1] !== "1")) fail();
      } catch { fail(); }
    });' "${allow_empty_state:-0}"
}

backup_terraform() {
  cd "$RX_REPO"
  local root name file count=0
  for root in $RX_TF_ROOTS; do
    name=${root//\//-}
    # The object itself is read: Terraform would need every root to be initialized.
    aws s3 cp "s3://$RX_STATE_BUCKET/$root/terraform.tfstate" - --region "$RX_REGION" --only-show-errors |
      encrypt "$dest/terraform/$name.tfstate.gpg"
    decrypt "$dest/terraform/$name.tfstate.gpg" | validate_state || die "invalid Terraform state: $root"
    for file in "terraform/$root"/*.tfvars; do
      [ -f "$file" ] || continue
      encrypt "$dest/terraform/$name.$(basename "$file").gpg" <"$file"
    done
    count=$((count + 1))
  done
  echo "PASS: $count Terraform states encrypted"
}

backup_images() {
  cd "$work"
  local entry name image
  # A private Docker configuration keeps the registry token out of the user's own configuration.
  DOCKER_HOST=$(docker context inspect --format '{{.Endpoints.docker.Host}}' | tr -d '\r')
  export DOCKER_HOST DOCKER_CONFIG="$RX_WORK/docker"
  mkdir -p docker
  for entry in $RX_IMAGES; do
    name=${entry%%=*}
    image=${entry#*=}
    aws ecr get-login-password --region "$RX_REGION" |
      docker login --username AWS --password-stdin "${image%%/*}" >/dev/null 2>&1 || die "registry login failed"
    docker pull --quiet "$image" >/dev/null
    docker save "$image" | encrypt "$dest/images/$name.tar.gpg"
    decrypt "$dest/images/$name.tar.gpg" | { tar -tf - >/dev/null && cat >/dev/null; } || die "invalid image archive: $name"
    echo "PASS: $name image encrypted and verified"
  done
}

# Prints a digest of every file; with "check" it also validates the restored database without showing content.
n8n_inspect_js() {
  cat <<'JS'
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const [root, mode] = process.argv.slice(1);
const fail = () => { console.error('n8n data validation failed'); process.exit(1); };
try {
  const lines = [];
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (entry.isFile()) lines.push(path.relative(root, file) + ' ' + crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
  });
  walk(root);
  let result = 'digest=' + crypto.createHash('sha256').update(lines.sort().join('\n')).digest('hex');
  if (mode === 'check') {
    if (!JSON.parse(fs.readFileSync(path.join(root, 'config'), 'utf8')).encryptionKey) fail();
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(root, 'database.sqlite'));
    const count = (table) => db.prepare('SELECT count(*) AS n FROM ' + table).get().n;
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') fail();
    const workflows = count('workflow_entity'), credentials = count('credentials_entity');
    if (workflows < 1 || credentials < 1) fail();
    result += ' workflows=' + workflows + ' credentials=' + credentials;
  }
  console.log(result);
} catch { fail(); }
JS
}

backup_n8n() {
  echo "n8n: stopping briefly for a consistent copy"
  mkdir -p "$dest/n8n"
  local script image volume source restored
  script=$(n8n_inspect_js)
  image=$(docker inspect --format '{{.Image}}' "$RX_N8N_CONTAINER" | tr -d '\r')
  volume=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/home/node/.n8n"}}{{.Name}}{{end}}{{end}}' "$RX_N8N_CONTAINER" | tr -d '\r')
  [[ $volume =~ ^[A-Za-z0-9_.-]+$ ]] || die "the n8n data volume was not found"
  [ "$(docker inspect --format '{{.State.Running}}' "$RX_N8N_CONTAINER" | tr -d '\r')" = true ] || die "n8n must be running"

  n8n_stopped=1
  docker stop --time 60 "$RX_N8N_CONTAINER" >/dev/null
  local -a reader=(docker run --rm --network none --mount "type=volume,source=$volume,target=/source,readonly")
  source=$("${reader[@]}" --entrypoint node "$image" -e "$script" /source hash | tr -d '\r')
  "${reader[@]}" --entrypoint tar "$image" -C /source -cf - . | encrypt "$dest/n8n/n8n-data.tar.gpg"
  start_n8n

  # Restored only into the memory of an isolated container.
  restored=$(decrypt "$dest/n8n/n8n-data.tar.gpg" |
    docker run --rm -i --network none --tmpfs /restore:mode=1777 --entrypoint sh "$image" \
      -c 'tar -xf - -C /restore && cat >/dev/null && node -e "$1" /restore check' sh "$script" | tr -d '\r')
  [[ $source =~ ^digest=[0-9a-f]{64}$ ]] && [ "${restored%% *}" = "$source" ] || die "restored n8n data differs"
  echo "PASS: n8n data restored identically (${restored#* })"
}

backup_recovery_files() {
  mkdir -p "$dest/recovery"
  local number=0 file target
  : >"$work/recovery-index.tsv"
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    number=$((number + 1))
    target=$(printf 'recovery/%03d.gpg' "$number")
    encrypt "$dest/$target" <"$file"
    [ "$(decrypt "$dest/$target" | sha256sum)" = "$(sha256sum <"$file")" ] || die "recovery file $number could not be verified"
    printf '%s\t%s\n' "$target" "$file" >>"$work/recovery-index.tsv"
  done <"$work/recovery-files.txt"
  encrypt "$dest/recovery/index.tsv.gpg" <"$work/recovery-index.tsv"
  echo "PASS: $number recovery file(s) encrypted and verified"
}

# Never overwrites: an object that already exists must have the size from the backup.
restore_s3() {
  cd "$work"
  decrypt "$dest/s3/index.tsv.gpg" >restore-index.tsv
  local file bucket key size target type cache magic found number=0
  for target in "$RX_PUBLIC_BUCKET" "$RX_PRIVATE_BUCKET"; do
    aws s3api list-objects-v2 --region "$RX_REGION" --bucket "$target" \
      --query 'Contents[].[Key,Size]' --output text | tr -d '\r' >"existing-$target.tsv"
  done
  while IFS=$'\t' read -r file bucket key size; do
    [[ "$file" =~ ^s3/[0-9]{5}\.gpg$ && "$size" =~ ^[0-9]+$ && -n "$key" ]] || die "invalid S3 index"
    case "$bucket" in
      restaurant-prod-public-images-*) target=$RX_PUBLIC_BUCKET cache='public, max-age=31536000, immutable' ;;
      restaurant-prod-private-images-*) target=$RX_PRIVATE_BUCKET cache='private, no-store' ;;
      *) die "unknown bucket in the S3 index" ;;
    esac
    number=$((number + 1))
    found=$(awk -F '\t' -v key="$key" '$1 == key { print $2 }' "existing-$target.tsv")
    if [ -n "$found" ]; then
      [ "$found" = "$size" ] || die "an object in $target differs from the backup"
      continue
    fi
    # The backup has no content type. Only known image formats are restored.
    decrypt "$dest/$file" >object.tmp
    [ "$(wc -c <object.tmp | tr -d ' ')" = "$size" ] || die "S3 object size mismatch in the backup"
    magic=$(head -c 12 object.tmp | od -An -v -tx1 | tr -d ' \n')
    case "$magic" in
      52494646????????57454250) type=image/webp ;;
      89504e470d0a1a0a*) type=image/png ;;
      ffd8ff*) type=image/jpeg ;;
      *) die "object $number is not a known image format" ;;
    esac
    aws s3 cp object.tmp "s3://$target/$key" --region "$RX_REGION" --only-show-errors \
      --content-type "$type" --cache-control "$cache" </dev/null
    rm -f object.tmp
  done <restore-index.tsv
  rm -f restore-index.tsv
  echo "PASS: $number S3 objects restored"
}

# Tags are immutable in the registry; an image that is already there is not pushed again.
restore_images() {
  cd "$work"
  local component repository tag remote loaded
  DOCKER_HOST=$(docker context inspect --format '{{.Endpoints.docker.Host}}' | tr -d '\r')
  export DOCKER_HOST DOCKER_CONFIG="$RX_WORK/docker"
  mkdir -p docker
  aws ecr get-login-password --region "$RX_REGION" |
    docker login --username AWS --password-stdin "$RX_REGISTRY" >/dev/null 2>&1 || die "registry login failed"
  for component in frontend backend migration; do
    repository=restaurant-prod-$component tag=app-$RX_RELEASE
    if [ "$component" = migration ]; then repository=restaurant-prod-backend tag=migration-$RX_RELEASE; fi
    aws ecr list-images --region "$RX_REGION" --repository-name "$repository" \
      --query 'imageIds[].[imageTag]' --output text | tr -d '\r' >registry-tags.txt
    if grep -Fxq "$tag" registry-tags.txt; then echo "PASS: $component image is already in the registry"; continue; fi
    remote="$RX_REGISTRY/$repository:$tag"
    loaded=$(decrypt "$dest/images/$component.tar.gpg" | docker load | tr -d '\r' | sed -n 's/^Loaded image\( ID\)\{0,1\}: //p')
    [ -n "$loaded" ] && [ "$(printf '%s\n' "$loaded" | wc -l)" -eq 1 ] || die "the archive of $component must contain one image"
    docker tag "$loaded" "$remote"
    docker push --quiet "$remote" >/dev/null
    echo "PASS: $component image pushed"
  done
}

# Runs a PostgreSQL program on the new database: target_pg ROLE PASSWORD DATABASE PROGRAM [ARGUMENTS]
target_pg() (
  src_password=$2
  RX_DB_USER=$1 RX_DB_NAME=$3
  shift 3
  source_pg "$@"
)

# Statements that set a login password as SCRAM verifier, so that no password reaches the server or its logs.
password_sql() {
  printf '%s\n' "$rotator_password" "$migrator_password" | node -e '
    const c = require("node:crypto");
    const lines = require("node:fs").readFileSync(0, "utf8").split("\n");
    const verifier = (password) => {
      const salt = c.randomBytes(16), rounds = 4096;
      const key = c.pbkdf2Sync(password, salt, rounds, 32, "sha256");
      const mac = (text) => c.createHmac("sha256", key).update(text).digest();
      const stored = c.createHash("sha256").update(mac("Client Key")).digest("base64");
      return "SCRAM-SHA-256$" + rounds + ":" + salt.toString("base64") + "$" + stored + ":" + mac("Server Key").toString("base64");
    };
    // Vault replaces the password of restaurant_app; until then nobody knows it.
    const roles = { restaurant_vault_rotator: lines[0], restaurant_migrator: lines[1], restaurant_app: c.randomBytes(32).toString("hex") };
    for (const [role, password] of Object.entries(roles)) {
      if (!/^[A-Za-z0-9]{32,}$/.test(password)) { console.error("invalid generated password"); process.exit(1); }
      console.log("ALTER ROLE " + role + " LOGIN PASSWORD \x27" + verifier(password) + "\x27;");
    }'
}

count_as_admin() {
  target_pg "$RX_ADMIN_USER" "$admin_password" postgres psql -X -q -A -t -v ON_ERROR_STOP=1 -c "$1" | tr -d '\r'
}

# Creates the roles once, sets new passwords and restores the data once. It may run again after an interruption.
provision_database() {
  cd "$work"
  local tables

  [ "$(count_as_admin "SELECT count(*) FROM pg_roles WHERE rolname = 'restaurant_vault_rotator'")" = 1 ] ||
    target_pg "$RX_ADMIN_USER" "$admin_password" postgres psql -X -q -v ON_ERROR_STOP=1 -f "$RX_REPO/database/provisioning/vault-rotation.sql" >/dev/null
  [ "$(count_as_admin "SELECT count(*) FROM pg_roles WHERE rolname IN ('restaurant_app', 'restaurant_migrator')")" = 2 ] ||
    target_pg "$RX_ADMIN_USER" "$admin_password" restaurant_prod psql -X -q -v ON_ERROR_STOP=1 -f "$RX_REPO/database/provisioning/prod-roles.sql" >/dev/null
  password_sql >passwords.sql
  target_pg "$RX_ADMIN_USER" "$admin_password" postgres psql -X -q -v ON_ERROR_STOP=1 --single-transaction -f - <passwords.sql >/dev/null
  rm -f passwords.sql
  echo "PASS: database roles and new passwords"

  [ "$RX_RESTORE_DATA" = true ] || return 0
  tables=$(target_pg restaurant_migrator "$migrator_password" restaurant_prod psql -X -q -A -t -v ON_ERROR_STOP=1 \
    -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')" | tr -d '\r')
  if [ "$tables" = 0 ]; then
    decrypt "$dest/database/restaurant_prod.dump.gpg" |
      target_pg restaurant_migrator "$migrator_password" restaurant_prod pg_restore --exit-on-error --single-transaction --no-password --dbname=restaurant_prod
  fi
  decrypt "$dest/database/source-facts.txt.gpg" >source.facts
  facts_sql | target_pg restaurant_migrator "$migrator_password" restaurant_prod psql -X -q -A -t -v ON_ERROR_STOP=1 | tr -d '\r' >restored.facts
  if ! cmp -s source.facts restored.facts; then
    echo "Different checks:" >&2
    { diff source.facts restored.facts || true; } | sed -n 's/^[<>] \([^=]*\)=.*/\1/p' | sort -u >&2
    die "the restored database does not match the backup"
  fi
  rm -f source.facts restored.facts
  echo "PASS: restored data, structure, migrations and privileges match the backup"
}

# Keeps the key of a new certificate authority, which is itself encrypted, together with its passphrase.
save_vault_ca() {
  local file="$dest/vault-ca.txt.gpg"
  case "$ca_key" in *ENCRYPTED*) ;; *) die "the key of the certificate authority is not encrypted" ;; esac
  rm -f "$file.new"
  printf '%s\n%s\n' "$ca_passphrase" "$ca_key" | encrypt "$file.new"
  [ "$(decrypt "$file.new")" = "$(printf '%s\n%s' "$ca_passphrase" "$ca_key")" ] || die "the certificate authority could not be verified"
  mv -f "$file.new" "$file"
  echo "PASS: new certificate authority encrypted"
}

# Lets the offline tests use single functions.
if [ "${RX_MODE:-release}" = library ]; then return 0; fi

if [ "${RX_MODE:-release}" = provision-database ]; then
  provision_database
  echo "OFFLINE-BACKUP-WORKER-PASS"
  exit 0
fi

# A wrong passphrase must stop a rebuild before anything is created.
if [ "${RX_MODE:-release}" = check-backup ]; then
  decrypt "$dest/database/source-facts.txt.gpg" >/dev/null 2>&1 || die "the passphrase does not open this backup"
  echo "OFFLINE-BACKUP-WORKER-PASS"
  exit 0
fi

if [ "${RX_MODE:-release}" = save-vault-ca ]; then
  save_vault_ca
  echo "OFFLINE-BACKUP-WORKER-PASS"
  exit 0
fi

if [ "${RX_MODE:-release}" = vault-setup ]; then
  # The passwords go to this one process only.
  RX_PASSPHRASE=$passphrase RX_ROTATOR_PASSWORD=$rotator_password RX_MIGRATOR_PASSWORD=$migrator_password \
    node "$RX_REPO/scripts/lib/vault-setup.mjs"
  if [ "$RX_VAULT_TASK" = show ] && [ -f "$dest/vault-ca.txt.gpg" ]; then
    ca_passphrase=$(decrypt "$dest/vault-ca.txt.gpg")
    printf '\nPassphrase of the Vault certificate authority:\n  %s\n' "${ca_passphrase%%$'\n'*}"
  fi
  echo "OFFLINE-BACKUP-WORKER-PASS"
  exit 0
fi

if [ "${RX_MODE:-release}" = restore-storage ]; then
  [ "$RX_RESTORE_DATA" != true ] || restore_s3
  [ "$RX_RESTORE_IMAGES" != true ] || restore_images
  echo "OFFLINE-BACKUP-WORKER-PASS"
  exit 0
fi

if [ "${RX_MODE:-release}" = states ]; then
  mkdir -p "$dest/terraform"
  allow_empty_state=1 # an interrupted teardown has already emptied some states
  backup_terraform
  echo "OFFLINE-BACKUP-WORKER-PASS"
  exit 0
fi

if [ "${RX_MODE:-release}" = recovery ]; then
  backup_recovery_files
  backup_n8n
  echo "OFFLINE-BACKUP-WORKER-PASS"
  exit 0
fi

mkdir -p "$dest"/{database,s3,images,terraform}
backup_database
test_restore
backup_s3
backup_terraform
backup_images
echo "OFFLINE-BACKUP-WORKER-PASS"
