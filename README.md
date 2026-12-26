# Restaurant Management Portal

Single-restaurant management web app with role-specific workspaces (Owner, Kitchen Staff, Waiter, Customer).

| Layer    | Stack                                                                 |
| -------- | --------------------------------------------------------------------- |
| Frontend | React 19 + Vite 8 + TypeScript 6 + Tailwind CSS 4, React Router 8, TanStack Query 5 |
| Backend  | NestJS 12 (ESM) + TypeScript 6, Prisma 7.10.1 (`@prisma/adapter-pg`)   |
| Database | PostgreSQL 17 (local Windows service, administered by the developer)  |
| Testing  | Vitest 5 (+ React Testing Library on the frontend, Supertest on the backend) |
| Linting  | ESLint 10 + typescript-eslint (strict, type-aware) in both apps       |

```text
.
├── frontend/   React app (port 5173)
├── backend/    NestJS API (port 3000, prefix /api/v1) + Prisma
└── docs/       Planning docs, progress tracker, endpoint lists and handover guide (Git-tracked)
```

**Start here for a handover:** [`docs/handover.md`](docs/handover.md) (architecture, role workflows, security controls,
known limitations and the remaining maintenance sequence). This README holds the setup and operating procedures.

> Scope note: this repository covers application development and local testing only.
> Containerisation, infrastructure, CI/CD and deployment are owned by the human developer.

## Prerequisites

- Node.js **>= 22.22** (developed on 24.x) and npm 11
- PostgreSQL 17 running locally on `127.0.0.1:5432`

## 1. Database setup (done by the developer, not by tooling)

Two roles and two databases are created manually (pgAdmin 4 or SQL Shell):

| Object                  | Purpose                                              | Owner                 |
| ----------------------- | ---------------------------------------------------- | --------------------- |
| `restaurant_dev`        | Development database                                 | `restaurant_migrator` |
| `restaurant-dev-shadow` | Prisma shadow database (wiped by Prisma, never real data) | `restaurant_migrator` |

| Role                  | Used by                         | Privileges |
| --------------------- | ------------------------------- | ---------- |
| `restaurant_app`      | NestJS runtime only             | LOGIN; no SUPERUSER/CREATEDB/CREATEROLE; CONNECT on `restaurant_dev`; USAGE on `public`; exact per-table privileges granted by migrations (privilege contract, Maintenance Phase 5); nothing automatic on future tables; no CREATE; cannot connect to the shadow DB |
| `restaurant_migrator` | Prisma CLI migrations only      | LOGIN; no SUPERUSER/CREATEDB/CREATEROLE; owns both databases; CREATE in `public` |

Database-level access (run as `postgres`, connected to the `postgres` database). PUBLIC loses CONNECT and TEMPORARY on both databases; only `restaurant_app` gets CONNECT on `restaurant_dev` (the owner keeps its own privileges). This also covers Gate D2, and `test/db/migration-history.db-spec.ts` asserts the resulting ACL `{restaurant_app=c/restaurant_migrator,restaurant_migrator=CTc/restaurant_migrator}` (entries compared sorted):

```sql
REVOKE ALL ON DATABASE restaurant_dev FROM PUBLIC;
GRANT CONNECT ON DATABASE restaurant_dev TO restaurant_app;
REVOKE ALL ON DATABASE "restaurant-dev-shadow" FROM PUBLIC;
```

Default privileges (so future migrator-created objects are usable by the runtime role; run while connected to **`restaurant_dev`**, because default privileges are per database):

```sql
ALTER DEFAULT PRIVILEGES FOR ROLE restaurant_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO restaurant_app;
ALTER DEFAULT PRIVILEGES FOR ROLE restaurant_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO restaurant_app;
```

Maintenance Phase 5 (migration `20261225140000_mp5_privilege_hardening`): the migration removes these two defaults again (deny by default) and grants every existing table, the sequence and the retention function explicitly; later migrations grant each new object explicitly. On a database where that migration is applied, do not re-run the two statements above: `npm run db:verify-privileges` reports them as drift.

Set passwords with SQL Shell's `\password <role>` so they never appear in query history.

## 2. Environment files (created by hand, Git-ignored)

| File                   | Variables                                       | Read by |
| ---------------------- | ----------------------------------------------- | ------- |
| `backend/.env`         | `DATABASE_URL` (restaurant_app), `PORT`, `HOST`, `CORS_ORIGIN`, `NODE_ENV`, throttling | NestJS runtime only |
| `backend/.env.migrate` | `MIGRATION_DATABASE_URL`, `SHADOW_DATABASE_URL` (restaurant_migrator) | `prisma.config.ts` and `scripts/db/*` only |
| `backend/.env` (F06) | `PUBLIC_WEB_ORIGIN` - public web origin for table QR/ordering links (bare origin; https in production; http only for localhost) | NestJS runtime |
| `backend/.env.schema-check` (optional) | `SCHEMA_CHECK_DATABASE_URL` (restaurant_schema_checker, disposable DB) | `prisma.schema-check.config.ts` and `npm run test:db:schema-check` only (section 6.7.2) |
| `frontend/.env` (optional) | `VITE_API_BASE_URL` (public, never secrets) | Vite |

Image management (Maintenance Phase 3, optional): `S3_IMAGE_MANAGEMENT_ENABLED` (default `false`), `AWS_REGION`,
`S3_PUBLIC_BUCKET_NAME`, `S3_PRIVATE_BUCKET_NAME` in `backend/.env` (or injected by Vault). Credentials come only from
the AWS SDK default provider chain (EKS Pod Identity / IRSA) - never put access keys in a file. Infrastructure contract:
[`docs/s3-integration-contract.md`](docs/s3-integration-contract.md).

```powershell
Copy-Item backend\.env.example backend\.env
Copy-Item backend\.env.migrate.example backend\.env.migrate
```

Then open each file in your editor and replace `<RUNTIME_PASSWORD>` / `<MIGRATOR_PASSWORD>`.

**URL-encoding:** characters other than `A–Z a–z 0–9 - _ . ~` in a password must be percent-encoded inside the URL:

| Character | `@`   | `:`   | `/`   | `#`   | `?`   | `&`   | `%`   | `+`   | space |
| --------- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- |
| Encoded   | `%40` | `%3A` | `%2F` | `%23` | `%3F` | `%26` | `%25` | `%2B` | `%20` |

Example: `Ab@1#x` becomes `Ab%401%23x`. The hyphenated database name `restaurant-dev-shadow` needs no encoding.

Credential separation guarantees:

- The API refuses to start if `MIGRATION_DATABASE_URL` or `SHADOW_DATABASE_URL` is present in its environment.
- `prisma.config.ts` reads only `backend/.env.migrate` (via `node:util.parseEnv`, not copied into `process.env`) and never reads `DATABASE_URL`. Prisma 7 does not auto-load `.env` files.
- Env validation and DB scripts never print URLs or passwords (only variable names, role names, booleans and SQLSTATE codes).

## 3. Install and run

### Backend (authorized developers only)

This repository is public, but the backend depends on an approved, security-patched Prisma build that is published
as **private** packages (`@zainab-mujahid/*` on GitHub Packages). Installing the backend therefore requires
authorized GitHub Packages access (`read:packages`); contributors without that access cannot complete the backend
dependency installation. Keep the access token only in your user-level npm configuration (or a CI secret): never
commit it, never add it to `backend/.npmrc` and never share it.

Install only with the approved prisma-lock workflow (details: `backend/tools/prisma-lock/README.md`):

```powershell
cd backend
node tools/prisma-lock/verify-lock.mjs              # verify the approved lockfile: must print PRISMA-LOCK-VERIFY-PASS
npm ci --ignore-scripts --no-audit --no-fund        # exact lockfile; lifecycle scripts disabled
$env:PRISMA_SCHEMA_ENGINE_BINARY = 'C:\path\to\verified\schema-engine.exe'   # approved engine for this platform
node tools/prisma-lock/engine-verify.mjs            # must print ENGINE-VERIFY-PASS
node node_modules/prisma/build/index.js generate    # installed local Prisma CLI (never npx)
node tools/prisma-lock/verify-install.mjs           # must print PRISMA-INSTALL-VERIFY-PASS
npm run start:dev                                   # http://127.0.0.1:3000/api/v1/health
```

Never run a plain `npm install` or `npm audit fix` in `backend/`, and never let Prisma download an engine itself.

### Frontend (second terminal)

```powershell
cd frontend
npm install
npm run dev            # http://localhost:5173
```

## 4. Quality checks

| Command (in `frontend/` or `backend/`) | Purpose |
| -------------------------------------- | ------- |
| `npm run lint`                         | ESLint (strict, type-aware), zero warnings allowed |
| `npm run typecheck`                    | TypeScript strict type check |
| `npm test`                             | Unit tests (Vitest) |
| `npm run test:e2e` (backend)           | HTTP e2e tests (Supertest, mocked DB) |
| `npm run build`                        | Production build |

## 5. Database scripts (backend)

| Script                        | What it does | Mutates DB? |
| ----------------------------- | ------------ | ----------- |
| `npm run prisma:validate`     | Validate Prisma schema/config | No |
| `npm run prisma:generate`     | Generate Prisma client into `src/generated/` | No |
| `npm run db:verify-roles`     | Read-only catalog checks of both roles, ownership, privileges and default privileges | No |
| `npm run db:verify-privileges -- --target=dev\|test` | Read-only, fail-closed comparison with the privilege contract (`scripts/db/privilege-contract.ts`); exit 1 on drift | No |
| `npm run db:assert-isolation` | Live check that the shadow DB is a different database (`-- --self-test` checks the guard refuses identical targets) | No |
| `npm run db:migrate:status`   | `prisma migrate status` | No |
| `npm run db:migrate:check-shadow` | Isolation preflight, then `prisma migrate diff --from-migrations --to-schema --exit-code` with the **shadow-only** config `prisma.shadow-check.config.ts` (no main-database URL is given to Prisma) | Shadow DB only (Prisma wipes/rebuilds it) |
| `npm run db:migrate:deploy`   | Isolation preflight, then `prisma migrate deploy` | **Yes — only with explicit approval** |
| `npm run test:db`             | Real-database suites: rollback-only runtime tests + read-only migrator checks (section 6.5) | No persistent data (sequence values advance) |
| `npm run test:db:isolated`    | F05 concurrency suite on the isolated `restaurant_test` database only (section 6.7.1); refuses any other database | **Yes — throw-away rows in `restaurant_test` only** |
| `npm run test:db:schema-check` | Fresh-schema verification on the disposable `restaurant_schema_check` database only (section 6.7.2): guarded reset, real `prisma migrate deploy`, schema/CHECK/emptiness checks | **Yes — drops and rebuilds schema `public` of `restaurant_schema_check` only** |
| `npm run unicode:generate`    | Regenerates the PostgreSQL 17 case table used for name keys (section 6.6); offline | No |
| `npm run auth:bootstrap-owner` | Interactive: creates the first Owner account (section 7.1); refuses if one exists | **Yes — one `users` row** |
| `npm run seed:demo -- ...` | Dev-only demo data (F21): "Demo" ingredients, categories, dishes with recipes, tables and two pending staff (section 5.1) | **Yes — only after the allowlist, identity and confirmation checks** |

### 5.1 Demo seed (F21)

Creates clearly identifiable demonstration data through the application's own services (same validation, row locks,
audit log lines and `INITIAL_STOCK` inventory movements as the Owner pages): 8 "Demo" ingredients with stock, 3 "Demo"
categories, 5 "Demo" dishes with recipes (put on the menu only after their recipe exists), tables 8101-8104 labelled
`Demo`, and two **pending** staff accounts (`demo.kitchen@example.test`, `demo.waiter@example.test`, reserved domain).

```powershell
cd backend
npm run build
npm run seed:demo -- --database=restaurant_test --owner-id=<id of an ACTIVE owner> --confirm=restaurant_test
```

- **Fails closed (exit 1, nothing written):** `NODE_ENV=production`; a database outside the allowlist
  (`restaurant_test`, `restaurant_dev`); `--confirm` not repeating the database name; a connection that is not
  `restaurant_app` on that database; an owner id that is not an active Owner; any existing record that would have to be
  changed (for example a non-demo table using 8101-8104, an archived demo ingredient, a demo email with another role).
- **Idempotent:** existing demo records are skipped and never modified; running it again creates nothing. Each service call
  commits on its own, so an interrupted run is completed by running it again (a dish left without its recipe gets the
  recipe and is then put on the menu). A demo record that differs from the seed definition (price, category, description,
  recipe or ingredient minimum) is refused instead of reused. Nothing is ever deleted.
- **No credentials:** no password, token or link is created for anyone to use. Ordering links and staff setup links that
  the services return are discarded; issue them from **Tables** (New link) and **Staff Management** (New setup link). The
  staff accounts are activated through the normal setup-link page.
- It reads `DATABASE_URL` from `backend/.env` and replaces only the database name; it prints counts, never URLs.
  `NODE_ENV=production` in the shell **or** in `backend/.env` refuses. Before any application code starts, a read-only
  preflight checks the database, role and owner; only then is the seed's own minimal Nest context (`DemoSeedModule`:
  Prisma plus the five services, no stock-alert reconciler, guards or controllers) created.
- Running it against `restaurant_dev` is the developer's decision (Claude only ran it on `restaurant_test`).

### Shadow-database safety (defense-in-depth, not an absolute guarantee)

Prisma **wipes the shadow database**. Two layers guard against pointing it at real data:

1. **Static guard (always active)** — `prisma.config.ts` runs on every Prisma CLI command, including direct `npx prisma ...`. It parses both URLs, normalises loopback hosts (`localhost`, `127.x`, `::1`), default ports, `?host=`/`?port=` overrides and percent-encoding, and refuses if they resolve to the same host/port/database, or if a URL cannot be parsed.
   *Limitation:* text-only; cannot detect different host names that resolve to the same server (machine hostname, LAN IP, hosts-file aliases, port forwarding, proxies).
2. **Live identity preflight** — `npm run db:assert-isolation` (run automatically by `db:migrate:*`) connects read-only and compares the server's own identity: `pg_postmaster_start_time()` + `inet_server_port()` (cluster) and the database OID.
   *Limitations:* only runs through npm scripts — **direct `npx prisma migrate ...` bypasses it** (the static guard still applies); reflects the moment it runs; theoretical collision if two clusters started in the same microsecond on the same port.

Always run migrations through the npm scripts, never accept a Prisma "reset" of `restaurant_dev` without explicit approval, and never point `SHADOW_DATABASE_URL` at `restaurant_dev`.

## 6. Database operations (F02)

All commands below run in `backend/`. Every database-changing step requires explicit human approval.

### 6.1 Role separation

| Role | Used by | Owns | May do |
| ---- | ------- | ---- | ------ |
| `restaurant_migrator` | Prisma CLI only (`backend/.env.migrate`) | `restaurant_dev`, `restaurant-dev-shadow`, all tables, sequence, enums | DDL via approved migrations |
| `restaurant_app` | NestJS runtime only (`backend/.env`) | nothing | DML on application tables (with the audit restrictions in 6.7); no DDL, no `_prisma_migrations`, no TEMP, no access to the shadow DB |

The API refuses to start if migration credentials are present in its environment; `prisma.config.ts` never reads `DATABASE_URL`.

### 6.2 Migration authoring policy (enforced by `scripts/db/migration-sql.spec.ts`)

- Schema changes are **new, additive migrations**. Applied migrations are never edited (the initial migration's SHA-256 is pinned in the test).
- Each `migration.sql` contains exactly one explicit `BEGIN; … COMMIT;`, sets `SET LOCAL lock_timeout` and `SET LOCAL statement_timeout`, and is ASCII-only with LF line endings.
- **Forbidden in every migration:** `DROP`, `TRUNCATE`, `DELETE FROM`, `UPDATE`, `INSERT INTO`, `CONCURRENTLY`, `ALTER TYPE`, `GRANT`, `REVOKE`, `CREATE/ALTER/DROP ROLE`, `CREATE EXTENSION`, `VACUUM`, `ROLLBACK`, `SAVEPOINT`.
- **Single, narrowly scoped exception (human-approved Q1b remediation):** only migration `20261116153418_name_key_builtin_lower` may `DROP CONSTRAINT`, and only for exactly `menu_categories_name_key_normalised_chk`, `menu_items_name_key_normalised_chk` and `ingredients_name_key_normalised_chk`, each re-added with the same name in the same `ALTER TABLE` using `COLLATE "pg_c_utf8"`. This is **not** a general permission: no `IF EXISTS`, no other `DROP`, and no other migration may contain `DROP CONSTRAINT`. Any future destructive operation needs a new explicit approval and test change.
- CHECK constraints are hand-written in the migration SQL (Prisma does not track them). In the initial migration the Prisma-generated block must equal an offline `prisma migrate diff --from-empty --to-schema` (drift test).
- Migrations never contain role names or privilege statements; privileges are applied by a human (6.7).

### 6.3 Prohibited commands against `restaurant_dev`

- `prisma migrate reset`, `prisma db push`, and `prisma migrate dev`. There is intentionally **no** npm script for `prisma migrate dev` (the former `db:migrate:dev` script was removed after F02 because it targeted `restaurant_dev` through `MIGRATION_DATABASE_URL`). Running `npx prisma migrate dev` directly is still technically possible and remains prohibited by policy.
- `prisma migrate resolve` without explicit approval.
- Accepting any Prisma prompt to reset or drop data.

### 6.4 Normal migration deployment (approved gate sequence)

1. Offline: `npm run lint`, `npm run typecheck`, `npm test` (includes the migration policy tests), `npm run prisma:validate`.
2. Preflight (read-only): `npm run db:assert-isolation` and `npm run db:verify-roles`.
3. Shadow dry run: `npm run db:migrate:check-shadow` — expect exit 0 and "No difference detected".
4. `npm run db:migrate:status` — confirm exactly the expected pending migration(s).
5. Deploy (after approval): `npm run db:migrate:deploy`.
6. Verify: `npm run db:migrate:status` ("Database schema is up to date!"), `npm run test:db`, `npm run db:verify-roles`.

**Approved deviation (F02):** the shadow workflow uses `prisma migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma --exit-code` with the shadow-only config `prisma.shadow-check.config.ts` **instead of** `prisma migrate dev`. These commands are **not equivalent**: the dry run proves the migrations apply cleanly from scratch on `restaurant-dev-shadow` and match `schema.prisma`; it does not create migration files, does not inspect or modify `restaurant_dev`, and does not record history. New migration SQL is produced offline (`prisma migrate diff --from-empty`/review) and reviewed by a human.

### 6.5 Database verification tests

`npm run test:db` (requires `backend/.env` and `backend/.env.migrate`):

- `test/db/gate-c.db-spec.ts` — runs only as `restaurant_app` on `restaurant_dev` (refuses otherwise); every write inside `BEGIN … ROLLBACK`, expected failures inside `SAVEPOINT`s, no `COMMIT`. Covers the privilege matrix, DDL rejection (42501), all CHECK/UNIQUE/FK/NOT NULL constraints, UUID v7 via Prisma, the order lifecycle, audit-table restrictions and full-range Unicode compatibility. `restaurant_dev` may contain legitimate data (bootstrapped Owner, staff, tokens, sessions): the suite records a baseline, checks every CHECK constraint against the reviewed contract (`test/contracts/check-constraints.ts`) and proves with a SHA-256 content fingerprint of every readable table that nothing was committed (only table names are reported, never digests or rows). **Stop the backend while it runs** (a running server may update `staff_sessions.last_seen_at`). Fresh-schema emptiness is verified separately by `npm run test:db:schema-check` (6.7.2).
- `test/db/migration-history.db-spec.ts` — forced read-only `restaurant_migrator` session: migration history and checksums, exact hardened ACLs.
- Sequence values (e.g. `orders_order_number_seq`) advance during tests; this is expected because sequences are non-transactional. No rows persist.

### 6.6 Unicode name keys

- Names are normalised with `normalizeName()` (`src/common/name-normalization.ts`); the key is `pgSimpleLower(name)`, never `String.prototype.toLowerCase()`.
- The database enforces `name_key = lower(btrim(name) COLLATE "pg_c_utf8")` (PostgreSQL 17 builtin provider, platform-independent).
- `npm run unicode:generate` regenerates `src/common/unicode/pg-simple-lower.generated.ts` from the installed PostgreSQL 17 headers (default `C:/Program Files/PostgreSQL/17/include/server/common`, override with `PG_COMMON_INCLUDE_DIR`). `scripts/unicode/pg-simple-lower.spec.ts` compares every code point when the headers are present.
- On any PostgreSQL major-version change: regenerate, run `npm test` and `npm run test:db` (full-range database comparison) before upgrading, and re-check existing `name_key` values.

### 6.7 Privilege-hardening runbook (human-executed in pgAdmin)

> **Maintenance Phase 5:** once migration `20261225140000_mp5_privilege_hardening` is applied, the table-level steps D1, E1, E2, D5 and S6 below are part of the migration chain (they are restated there, exactly), and the rollback block below must **not** be used: the MP5 reverse SQL (recorded in `docs/implementation-plan.txt`) is the only approved rollback. Database-level D2 stays human-executed.

Execute as **`postgres`** (superuser; acts as the object owner) or as the owner **`restaurant_migrator`**, in a Query Tool connected to the **target database** (`restaurant_dev` here). Run one statement at a time and verify after each.

| Step | SQL | Expected effect |
| ---- | --- | --------------- |
| D1 | `REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLE public._prisma_migrations FROM restaurant_app;` | runtime cannot read/modify migration history (42501) |
| D2 | `REVOKE TEMPORARY ON DATABASE restaurant_dev FROM PUBLIC;` | runtime cannot create temp tables (42501); migrator keeps its own TEMP |
| E1 | `REVOKE UPDATE, DELETE ON TABLE public.inventory_movements FROM restaurant_app;` | stock ledger is append-only for the runtime (INSERT/SELECT kept) |
| E2 | `REVOKE DELETE ON TABLE public.payments FROM restaurant_app;` | payments cannot be deleted by the runtime (INSERT/SELECT/UPDATE kept) |
| D5 (F03) | `REVOKE DELETE ON TABLE public.staff_sessions FROM restaurant_app;` | login sessions are revoked (`revoked_at`), never deleted by the runtime (SELECT/INSERT/UPDATE kept); run after migration `20261120100000_staff_sessions` |
| S6 (F05) | `REVOKE DELETE ON TABLE public.users, public.staff_setup_tokens FROM restaurant_app;` | staff accounts are deactivated and setup tokens expired/used, never hard-deleted by the runtime (SELECT/INSERT/UPDATE kept) |

Verification (effective privileges, read-only):

```sql
SELECT has_table_privilege('restaurant_app','public._prisma_migrations','SELECT')    AS d1_sel,  -- false
       has_database_privilege('restaurant_app', current_database(), 'TEMPORARY')     AS d2_temp, -- false
       has_table_privilege('restaurant_app','public.inventory_movements','UPDATE')   AS e1_upd,  -- false
       has_table_privilege('restaurant_app','public.inventory_movements','DELETE')   AS e1_del,  -- false
       has_table_privilege('restaurant_app','public.payments','DELETE')              AS e2_del,  -- false
       has_table_privilege('restaurant_app','public.payments','UPDATE')              AS e2_upd,  -- true
       has_table_privilege('restaurant_app','public.users','DELETE')                 AS s6_usr,  -- false
       has_table_privilege('restaurant_app','public.staff_setup_tokens','DELETE')    AS s6_tok,  -- false
       has_table_privilege('restaurant_migrator','public._prisma_migrations','INSERT') AS mig_ok; -- true
```

Then run `npm run test:db` (asserts the exact ACLs) and `npm run db:verify-roles`.

Rollback (restores the original ACLs exactly):

```sql
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public._prisma_migrations TO restaurant_app;
GRANT TEMPORARY ON DATABASE restaurant_dev TO PUBLIC;
GRANT UPDATE, DELETE ON TABLE public.inventory_movements TO restaurant_app;
GRANT DELETE ON TABLE public.payments TO restaurant_app;
GRANT DELETE ON TABLE public.staff_sessions TO restaurant_app;
GRANT DELETE ON TABLE public.users, public.staff_setup_tokens TO restaurant_app;
```

**When to run it**

- **First-time setup of a fresh database:** after the human creates roles/databases and default privileges (section 1) and the **first** `npm run db:migrate:deploy` creates the tables and `_prisma_migrations`, run D1, D2, E1 and E2 immediately, then verify. Until then the runtime role holds DML on `_prisma_migrations` and the audit tables.
- **Normal deployments to an already-hardened database:** ACLs persist, so D1–E2 are not re-run; always verify afterwards (6.4 step 6). If a migration adds a **new table**, it automatically receives runtime DML (see 6.8) — review whether it needs restrictions (separate approval).

### 6.7.1 Isolated test database `restaurant_test` (F05)

Concurrency tests (`npm run test:db:isolated`) commit throw-away rows, so they never run against `restaurant_dev`: the helper refuses unless it is connected as `restaurant_app` to `restaurant_test`. It reuses the `restaurant_app` credentials from `backend/.env` with the database name replaced (no extra secret file).

Create it as `postgres` (connected to the `postgres` database) **after** all hardening steps above, with the backend stopped and pgAdmin disconnected from `restaurant_dev` (a template copy needs it idle):

```sql
CREATE DATABASE restaurant_test TEMPLATE restaurant_dev OWNER restaurant_migrator;
REVOKE ALL ON DATABASE restaurant_test FROM PUBLIC;
GRANT CONNECT ON DATABASE restaurant_test TO restaurant_app;
```

The copy carries the schema, migration history, table ACLs and default privileges (and existing dev rows). After every new migration, refresh it: `DROP DATABASE restaurant_test;` and create it again. Each developer creates their own copy locally.

### 6.7.2 Disposable schema-check database `restaurant_schema_check` (F02 Gate C maintenance)

`npm run test:db:schema-check` proves that the approved migrations build the expected schema **from empty**, without touching `restaurant_dev`, `restaurant-dev-shadow` or `restaurant_test`. It uses its own least-privilege role `restaurant_schema_checker` (owner of this one database only; no SUPERUSER/CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS/INHERIT, no role memberships, no CONNECT on any project database) and its own credentials file `backend/.env.schema-check` (Git-ignored; template `backend/.env.schema-check.example`).

The role and database are created **by the human only** (exact SQL in `docs/implementation-plan.txt`, F02 maintenance record). The suite fails closed unless the live guard (`scripts/db/schema-check-guard.ts`) confirms database, owner, marker comment `rmp:disposable-schema-check`, `current_user = session_user`, role attributes, no memberships, effective CONNECT, no extra schemas and the same cluster as `restaurant_dev`. It then holds a session-level advisory lock for the whole run, resets schema `public` in one guarded transaction, runs the local Prisma CLI without a shell and with an allowlisted environment (`--config prisma.schema-check.config.ts`), and verifies: migration history created during this run with checksums equal to the files, exactly the expected tables and enums (derived offline from `schema.prisma`), `prisma migrate diff --exit-code` = 0, CHECK constraints equal to the reviewed contract (and PostgreSQL re-deparses each reviewed migration source to the same definition), and zero rows. Unset all `PG*` environment variables before running it.

Known limitations: `postgres`/`template0`/`template1` stay connectable through PostgreSQL's default PUBLIC grant (no app data; changing that needs separate approval). If the test process itself is killed, the advisory lock is released by PostgreSQL when the session ends; a Prisma child already running may finish its own transaction-wrapped migration first, and the next run resets the database again.

### 6.8 Default privileges and post-migration privilege guard

**Maintenance Phase 5 (prepared at Gate 2; applied to a database only at the approved Gates 3/4):** future tables and sequences created by the migration role receive **no** privileges automatically, new functions are not executable by PUBLIC, and `npm run db:verify-privileges -- --target=dev|test` is the read-only post-migration guard: it compares tables, column grants, the sequence, functions (SECURITY DEFINER allowlist and fixed `search_path`), schema and database privileges, default privileges, ownership and role memberships with the contract and exits 1 on any drift. `npm run db:verify-roles` runs the same comparison. The text below describes the state **before** that migration.

`ALTER DEFAULT PRIVILEGES FOR ROLE restaurant_migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO restaurant_app` grants runtime DML on **every future table** the migrator creates — including `_prisma_migrations` whenever Prisma creates it on an empty database, and any future audit table. A **post-migration privilege guard** (a read-only check that fails if the runtime role holds any privilege on `_prisma_migrations` or TEMP on the database) is **pending and not implemented**. Until it exists, the verification in 6.7 is **mandatory** after creating a fresh database and after every migration deployment.

## 7. API

All endpoints are served under `/api/v1`. The contract register lives in `docs/api-endpoints.txt`; the one-line-per-route list lives in `docs/endpoints.txt`. Both are Git-tracked.

- `GET /api/v1/health` — public, minimal: `{ "status": "ok"|"error", "database": "up"|"down", "timestamp" }`, `200` or `503`, `Cache-Control: no-store`. It intentionally exposes no versions, hosts or error details. Production readiness/diagnostic checks may require separate access controls.

- `POST /api/v1/auth/login`, `POST /api/v1/auth/logout`, `GET /api/v1/auth/me` — staff authentication (F03, see below).

Security baseline: Helmet headers, explicit CORS allowlist (no `*`), global ValidationPipe (`whitelist`, `forbidNonWhitelisted`), global rate limiting, centralised safe error responses with request IDs, `x-powered-by` disabled, API bound to `127.0.0.1` by default.

### 7.1 Staff authentication (F03)

- **Who logs in:** staff only (`OWNER`, `KITCHEN_STAFF`, `WAITER`). Customers are unauthenticated guests (decision A2).
- **Deny by default:** a global guard requires a valid session on every route except those marked `@Public()` (`/health`, `/auth/login`, `/auth/logout`). `@Roles(...)` restricts a route to roles; the role always comes from the database.
- **Sessions (D1/D2):** login creates a row in `staff_sessions` and sets the HttpOnly cookie `rmp_session` (`SameSite=Strict`, `Path=/api/v1`, `Secure` in production). Only the SHA-256 hash of the token is stored. Every request re-checks revocation, absolute expiry (`SESSION_ABSOLUTE_TTL_MINUTES`, default 720), idle timeout (`SESSION_IDLE_TIMEOUT_MINUTES`, default 120) and `users.is_active` — deactivated staff lose access on their next request. Logout revokes the session (`revoked_at`).
- **CSRF:** every POST/PUT/PATCH/DELETE must carry an `Origin` header from `CORS_ORIGIN` (403 otherwise), in addition to `SameSite=Strict`.
- **Passwords:** Argon2id (m=19 MiB, t=2, p=1) via `@node-rs/argon2`; new passwords 12–128 characters. Login failures return one generic `401 Invalid email or password.` with equalised timing; login is limited to 5 attempts per minute per IP.
- **First Owner (D3):** in `backend/`, run `npm run auth:bootstrap-owner` in an interactive terminal and type the name, email and password (hidden). There are no default or seeded credentials; the script refuses if an Owner already exists and prints only the new account id. Further staff accounts are created by the Owner in F05.
- **After pulling F03 on another laptop:** the backend install workflow (section 3), `npm run db:migrate:check-shadow`, `npm run db:migrate:deploy`, then run D5 (section 6.7) as `postgres`, then `npm run test:db`.

### 7.2 Staff management and onboarding (F05)

- **Owner only:** `/api/v1/staff/*` is `OWNER`-only on the server. Only `KITCHEN_STAFF` and `WAITER` accounts are managed; `OWNER` accounts are never listed, created, changed or deactivated here (they return 404).
- **Lifecycle:** *Pending* (created, no password) → *Active* (setup completed) → *Deactivated*. Previously activated accounts can be reactivated; accounts deactivated before completing setup cannot. Email can be changed only while pending (old setup links stop working).
- **Setup links (S1/S2):** creating a staff member (or "New setup link") returns `<web origin>/setup-password#token=…` **once** (`Cache-Control: no-store`). The web origin is the first `CORS_ORIGIN` entry (never the request's Host header). The token is 32 random bytes; only its SHA-256 hash is stored. Links work once, expire after 24 hours and die when replaced. The Owner shares the link privately (no email service in the MVP).
- **Sessions:** deactivation and role changes revoke every session of that account in the same transaction; the frontend sends the user to sign in on their next request (no real-time push).
- **After pulling F05 on another laptop:** no migration. Run S6 (section 6.7) as `postgres`, create `restaurant_test` (section 6.7.1), then `npm run test:db` and `npm run test:db:isolated`.

### 7.3 Restaurant tables and QR ordering links (F06)

- Owner page `/owner/tables`: add/edit tables (number 1-9999, optional label), deactivate/reactivate, and create a new
  ordering link. Each link (`<PUBLIC_WEB_ORIGIN>/menu#table=<token>`) and its QR code are shown **once**; the server
  stores only a SHA-256 hash, so a lost link is replaced with **New link** (previously printed QR codes stop working).
- QR codes are generated in the browser (`qrcode-generator`, no external service). Download the PNG and print at 100 %.
- A `localhost` link cannot be opened from a separate phone; printed QR codes need the public HTTPS origin.
- **Configure `PUBLIC_WEB_ORIGIN`** in `backend/.env` (both developers, before starting the backend after pulling F06):
  `PUBLIC_WEB_ORIGIN=http://localhost:5173` locally; the public `https://` frontend origin in production. The API refuses
  to start without it.
- Live verification: `npm run test:db:isolated` also runs `test/db-isolated/f06-tables-concurrency.db-spec.ts`
  (restaurant_test only; table numbers 9000-9999; deletes only the rows it created).

### 7.4 Low-stock alerts (F17, dashboard only)

- **Status:** `0` = out of stock; `0 < stock < minimum` = low; otherwise healthy (exactly at the minimum is healthy).
- **Bell and page (Owner only):** every stock change updates the alert in the same database transaction. An alert is unread
  when it opens and again when it gets worse (low -> out). Reading only clears the bell; the alert ends when the stock is back
  at the minimum, the minimum is lowered, or the ingredient is archived. Other devices see changes at their next poll (30 s).
- **No e-mail:** the former Lambda/SQS/SES e-mail integration was permanently removed in Maintenance Phase 2
  (2026-12-25); the application calls no AWS service. `STOCK_EMAIL_ENABLED`, `STOCK_EMAIL_QUEUE_URL` and `AWS_REGION` are
  no longer read and can be deleted from `backend/.env`. The `notification_outbox` table and its enum are dropped by
  migration `20261225120000_mp2_drop_notification_outbox` (backups and rollback:
  `docs/implementation-plan.txt`).
- **Do not edit stock directly in the database.** A check at startup and every 5 minutes corrects the alerts, but it cannot
  know what happened in between.
- **After pulling F17 (both laptops):** stop the backend and follow `docs/implementation-plan.txt`, F17, "GATE 2 PROCEDURE"
  (exact commands, backups and checks); any failing step stops the procedure:
  1. Install only with the patched Prisma workflow of section 3 (details: `backend/tools/prisma-lock/README.md`): verify the
     approved lockfile (`verify-lock.mjs`), `npm ci --ignore-scripts`, verify the trusted schema engine (`engine-verify.mjs`
     with `PRISMA_SCHEMA_ENGINE_BINARY`), generate Prisma Client with the installed local CLI
     (`node node_modules/prisma/build/index.js generate`) and verify the installed packages (`verify-install.mjs`).
  2. Verify database isolation (`npm run db:assert-isolation`) and take and verify backups of `restaurant_dev` and
     `restaurant_test` outside the repository before any migration.
  3. Apply the migration only after explicit human approval (section 6.4; `restaurant_test` with the local CLI as written in
     the GATE 2 PROCEDURE).
  4. Before the backend starts, run the `REVOKE DELETE` on `stock_alerts` (historically also on `notification_outbox`)
     in both databases, check it, and run `npm run test:db` and `npm run db:verify-roles`; only then start the backend.
  Never use `npx prisma`, a plain `npm install`, `npm audit fix` or an automatic Prisma upgrade.

### 7.5 Owner dashboard (F18)

- **Route:** `/owner` (Owner only; `GET /api/v1/dashboard/owner`, kitchen and waiter get 403). Every figure comes from the
  server; the page never shows sample numbers.
- **Right now:** pending, preparing, ready and served-but-unpaid orders, and ingredients that are low or out of stock (with
  the unread alert count). These are current and do not change with the selected period.
- **Period figures:** paid sales (net, after discounts, by payment time), paid orders, average paid order (paid sales /
  paid orders), discounts, total orders (placed and not cancelled) and cancelled orders, each compared with the period
  before. A period that includes today is compared up to the same elapsed time. Periods: today, yesterday, last 7 / 30
  days, this month, previous month and a custom range of at most 92 days (no future dates).
- **Business days** are calendar days in `BUSINESS_TIMEZONE` (optional in `backend/.env`, default `Asia/Karachi`; an
  invalid zone stops startup). The browser and server machine time zones are never used.
- **Chart and dishes:** daily paid sales (Today shows a separate seven-day trend) with a table view; top five dishes by
  quantity, with gross sales at order-time prices before discounts (not the same as paid sales).
- **Refresh:** every 30 seconds while the tab is visible, and when it becomes visible again. Metric definitions:
  `docs/implementation-plan.txt`, PHASE 18.

### 7.6 Inventory, menu, ordering, kitchen, serving and billing (F07-F16)

Full contracts (roles, validation, responses, errors) are in `docs/api-endpoints.txt`; this is the operating summary.

| Feature | Who | What the server guarantees |
| ------- | --- | -------------------------- |
| F07 Ingredients | Owner | Units g / ml / pcs, minimum stock, NFC names unique per key; archive instead of delete |
| F08 Stock adjustments | Owner | `Idempotency-Key` per submission, optimistic stock version, append-only movement ledger, no negative stock |
| F09 Menu | Owner; public menu for guests | Categories and dishes with server prices; public `GET /menu` shows only public fields (no recipes or stock) |
| F10 Recipes | Owner | A dish can be available only with a recipe; an empty recipe takes it off the menu |
| F11 Customer ordering | Guests with a table link | Table token verified; totals computed from database prices; per-order tracking token (hash stored) |
| F12 Kitchen acceptance | Kitchen | PENDING -> PREPARING under a row lock; recipe stock deducted exactly once, or refused with an insufficient-stock error |
| F13 Ready | Kitchen | PREPARING -> READY; duplicate or concurrent clicks cannot repeat it |
| F14 Serving | Waiter | READY -> SERVED with the serving waiter recorded; a second waiter gets 409 |
| F15 Order views | Owner, kitchen, waiter; guests via tracking tokens | Role-filtered lists and details; guests see only orders whose tokens they hold |
| F16 Billing | Owner | Cash payment only after SERVED; one payment per order; discount and actor recorded; no edit or delete in the app |
| F21 Cancellation | Owner | PENDING only, reason required (3-300); history kept; no stock or payment change |

Staff lists refresh every 10 seconds while visible; dashboards and the stock-alert bell every 30 seconds.
**Order cancellation (F21 D3):** in the Owner order dialog (**All Orders** -> View), shown only while the order waits for
the kitchen; `POST /api/v1/orders/:id/cancel`. Guests then see "cancelled" when tracking; kitchen and waiter lists drop it.

### 7.7 Kitchen dashboard (F19)

- **Route:** `/kitchen` (Kitchen staff only; `GET /api/v1/dashboard/kitchen`). Pending, preparing and ready counts, orders
  made ready today (business day) and the eight longest-waiting pending/preparing orders. No prices or payment data.

### 7.8 Waiter dashboard (F20)

- **Route:** `/waiter` (Waiters only; `GET /api/v1/dashboard/waiter`). Ready to serve, active orders (pending + preparing +
  ready), pending, preparing, active tables (tables with an active order, not physical occupancy) and "Served by you
  today" (always the signed-in waiter; no waiter id is accepted from the browser). The ready list serves through the F14
  dialog and endpoint, then re-reads the figures (no optimistic counts).

### 7.9 Images and staff profiles (Maintenance Phase 3)

- **My Profile** (`/owner/settings`, `/kitchen/profile`, `/waiter/profile`): every staff member uploads, previews,
  replaces and removes **their own** profile picture (`/api/v1/me/...`). The header shows the picture beside the name,
  or Unicode-safe initials (Zainab Mujahid -> ZM, Sara -> S) on a deterministic, AA-contrast colour.
- **Owner**: restaurant logo (Settings; shown in customer and staff headers, Restonex mark as fallback), dish photos
  (Menu Management -> Photo; shown on the customer menu and as small lazy thumbnails on kitchen and waiter tickets) and
  staff pictures in Staff Management (view only).
- **Flow**: the browser uploads directly to the private S3 bucket with a 5-minute presigned POST (max 5 MB); the backend
  verifies the exact bytes (JPEG/PNG/WebP only, no animation, max 40 MP / 8000 px), re-encodes to WebP without metadata
  and publishes it (dishes and logo: public bucket; avatars: private bucket, 5-minute presigned GET). Old objects are
  deleted by a background sweeper only after nothing references them.
- **Disabled mode** (`S3_IMAGE_MANAGEMENT_ENABLED=false`, the default): no AWS call; initials and placeholders.
- **sharp** (libvips) is installed with `--ignore-scripts` from prebuilt packages: verified on Windows x64; Linux glibc
  and musl (x64/arm64) prebuilt binaries are optional dependencies in the lockfile, so container images need no
  compiler. Install on the target platform (do not copy `node_modules` between operating systems).
- Live AWS buckets, IAM, CORS and lifecycle are human-owned and **PENDING INFRASTRUCTURE**.

## 8. Theme (Light / Dark / System)

- Every page has the **Colour theme** control (Light, Dark, System) in its header. System follows the operating system and
  changes with it; Light or Dark is remembered in `localStorage` (key `restonex-theme`, the preference word only).
- `frontend/public/theme-init.js` (a same-origin script in `<head>`, no inline script, so no CSP exception) applies the
  theme before the app starts; `src/lib/theme.ts` keeps it in step across tabs.
- Colours come from semantic tokens in `src/styles/index.css` (`:root` and `:root[data-theme='dark']`); Tailwind's
  `dark:` variant follows the same attribute. Use tokens, never hard-coded colours, in new components.
- Page-level visual consistency, first-paint flash and real-device checks are scheduled for the UI/UX modernization task.

## 9. Testing procedures

| Suite | Command (folder) | Database | Notes |
| ----- | ---------------- | -------- | ----- |
| Backend unit | `npm test` (backend) | none | Set `PRISMA_SCHEMA_ENGINE_BINARY` to the verified engine, or 4 engine safeguard tests fail |
| Backend e2e | `npm run test:e2e` (backend) | none (mocked) | HTTP contracts, RBAC, validation, throttling |
| Isolated live | `npm run test:db:isolated` (backend) | `restaurant_test` | Commits throw-away rows and keeps its fixtures by design; reserves tables 8999 and 9000-9999 |
| Dev live | `npm run test:db` (backend) | `restaurant_dev` | Rollback-only, but sequence values advance; run only with approval and the backend stopped |
| Schema check | `npm run test:db:schema-check` (backend) | `restaurant_schema_check` | Drops and rebuilds that disposable schema only |
| Frontend | `npm test`, `npm run lint`, `npm run typecheck`, `npm run build` (frontend) | none | React Testing Library |

Browser checks use an isolated backend on `restaurant_test` with its own port and `CORS_ORIGIN`, plus a matching Vite dev
server (`VITE_API_BASE_URL`). Use dedicated, clearly named test accounts and deactivate them afterwards.

## 10. Handover, known limitations and remaining work

See [`docs/handover.md`](docs/handover.md). In short: the application is **not** declared production-ready and has
**no** final security clearance. Dependency remediation (cross-spawn / minimatch) was completed on 2026-12-25
(Maintenance Phase 1); Maintenance Phase 2 (Lambda/SQS/SES and e-mail outbox removal) was completed on 2026-12-25;
AWS infrastructure cleanup stays with the owner. Maintenance Phase 3 (S3 image management) was completed on 2026-12-25
for the application side (restaurant_dev migrated by the owner: verify-roles 24/24, test:db 53/53); the live AWS side is
PENDING INFRASTRUCTURE. Open items include live AWS verification, UI/UX modernization, database permission hardening
(S-F06-1, S-F07-1, S-F09-1, S-F16-1 and the deferred F02 items) and the final regression and security verification.

## 11. Git hygiene

Git operations are performed by the developer. `.gitignore` excludes all `.env*` files except `*.example`, build output and the generated Prisma client. `docs/` (including `implementation-plan.txt`, `progress-tracker.txt` and `endpoints.txt`) and `CLAUDE.md` are Git-tracked. Verify locally with:

```powershell
git check-ignore -v backend/.env backend/.env.migrate frontend/.env
git ls-files docs CLAUDE.md
git status
```
