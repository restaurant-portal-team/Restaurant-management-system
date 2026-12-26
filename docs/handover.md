# Restaurant Management Portal — Handover Guide

Status of this document: written during F21 (Final integration, quality and handover), 2026-12-25. It describes the
application **as implemented** and separates it clearly from **planned** work. It is not a production-readiness
statement and not a security clearance: live AWS S3 infrastructure, database permission hardening and the final
regression and security verification are still open (UI/UX modernization: Maintenance Phase 4, completed 2026-12-25).

Authoritative records: `docs/implementation-plan.txt` (scope, decisions, verification history), `docs/progress-tracker.txt`
(task checklist), `docs/api-endpoints.txt` (API contracts), `docs/endpoints.txt` (one line per implemented route),
`README.md` (setup and operating procedures), `CLAUDE.md` (development governance).

## 1. Architecture

| Layer | Implementation |
| ----- | -------------- |
| Browser app | React 19 + Vite + TypeScript + Tailwind CSS 4, React Router, TanStack Query (`frontend/`) |
| API | NestJS 12 (ESM), global prefix `/api/v1`, port 3000 by default, bound to `127.0.0.1` (`backend/`) |
| Data | PostgreSQL 17 via Prisma 7.10.1 (approved patched private packages) with `@prisma/adapter-pg` |
| Roles | `restaurant_app` (runtime DML only), `restaurant_migrator` (migrations only), separate credentials files |
| AWS | none: F17 Lambda/SQS/SES e-mail removed in Maintenance Phase 2 (alerts are dashboard only) |

Backend modules (`backend/src/`): `auth` (sessions, guards, CSRF), `staff`, `tables`, `ingredients`, `inventory`,
`menu`, `recipes`, `orders` (guest ordering, order views, tracking), `kitchen`, `waiter`, `billing`, `stock-alerts`,
`dashboard` (owner, kitchen, waiter), `health`, `prisma`, `config`, `common`, `seed`
(dev-only demo seed, F21).

Frontend (`frontend/src/`): `app` (router, navigation), `layouts` (root, guest and staff shells), `routes` (pages),
`features/*` (API clients, parsers and hooks per domain), `components/ui`, `lib` (API client, theme), `styles` (tokens).

Request flow: browser -> `fetch` with the HttpOnly session cookie and an `Origin` header -> global guards (session,
roles, throttling, CSRF origin check) -> ValidationPipe (whitelist, forbid unknown fields) -> service (Prisma
transactions, row locks, conditional state transitions) -> allowlisted response DTO -> centralised safe error filter.

## 2. Roles and workflows (implemented)

| Role | Signs in? | Workspace | Main actions |
| ---- | --------- | --------- | ------------ |
| Owner | yes | `/owner` | Dashboard, menu and recipes, ingredients, stock adjustments and history, low-stock alerts, tables and QR links, staff management, all orders, billing |
| Kitchen staff | yes | `/kitchen` | Dashboard, new orders (accept -> stock deducted), preparing (mark ready), ready, history |
| Waiter | yes | `/waiter` | Dashboard with Serve, active orders, ready to serve, served orders |
| Customer | **no** (guest, decision A2) | `/menu`, `/cart`, `/my-orders` | Order from a table link, track own orders |

End-to-end order journey: Owner creates ingredients, dishes and recipes, and a table with an ordering link -> guest
opens the link, places an order (server prices) -> kitchen accepts (PENDING -> PREPARING, recipe stock deducted exactly
once) and marks it ready -> waiter serves (READY -> SERVED) -> Owner records the cash payment (SERVED + PAID). Low stock
raises an in-app alert for the Owner in the same transaction as the stock change.

Account workflow: the first Owner is created with `npm run auth:bootstrap-owner` (interactive). The Owner creates kitchen
and waiter accounts; each gets a one-time setup link (24 hours, shared privately) and sets a password on
`/setup-password`. Deactivation and role changes revoke all sessions of the account.

## 3. Local setup

Follow `README.md` sections 1-3 (databases and roles, environment files, patched Prisma install workflow, run). Ports:
frontend 5173, API 3000. Environment variables are documented in `backend/.env.example`, `backend/.env.migrate.example`,
`backend/.env.schema-check.example` and `frontend/.env.example` (placeholders only; real `.env` files are Git-ignored).

| Variable | Where | Purpose |
| -------- | ----- | ------- |
| `DATABASE_URL` | backend/.env | runtime role connection (restaurant_app) |
| `CORS_ORIGIN` | backend/.env | allowed browser origin(s); also the CSRF origin allowlist and setup-link origin |
| `PUBLIC_WEB_ORIGIN` | backend/.env | origin used in table ordering links |
| `HOST`, `PORT`, `NODE_ENV` | backend/.env | API binding and mode |
| `THROTTLE_TTL_MS`, `THROTTLE_LIMIT` | backend/.env | global rate limit |
| `SESSION_ABSOLUTE_TTL_MINUTES`, `SESSION_IDLE_TIMEOUT_MINUTES` | backend/.env | session lifetime |
| `BUSINESS_TIMEZONE` | backend/.env (optional) | business-day boundaries, default `Asia/Karachi` |
| `STOCK_EMAIL_*`, `AWS_REGION` | none | removed (Maintenance Phase 2); delete from `backend/.env` |
| `MIGRATION_DATABASE_URL`, `SHADOW_DATABASE_URL` | backend/.env.migrate | migrator role only; the API refuses to start if present |
| `SCHEMA_CHECK_DATABASE_URL` | backend/.env.schema-check | disposable schema-check database only |
| `VITE_API_BASE_URL` | frontend/.env | public API base URL (never secrets) |

Database and migrations: `README.md` section 6 (role separation, migration policy, prohibited commands, approved
deployment sequence, privilege-hardening runbook, `restaurant_test` and `restaurant_schema_check`). Migrations and every
database-changing step need explicit human approval; never use `npx prisma`, `prisma migrate dev/reset` or `db push`.

Demo data: `README.md` section 5.1 (`npm run seed:demo`, allowlisted databases, explicit confirmation, idempotent, no
credentials).

## 4. API

60 implemented routes under `/api/v1` (`docs/endpoints.txt`; 49 verified against the controllers in F21, 11 image routes
added in Maintenance Phase 3). Public routes: `GET /health`, `POST /auth/login`, `POST /auth/logout`,
`POST /staff/setup-password`, `GET /menu`, `POST /orders`, `POST /orders/verify-table`, `POST /orders/track`,
`GET /branding`. Every other route requires a staff session and is role-restricted on
the server. Contracts, validation and error codes: `docs/api-endpoints.txt`.

## 5. Security controls (implemented)

- Authentication: staff only; Argon2id passwords; HttpOnly `SameSite=Strict` session cookie, hashed session tokens,
  absolute and idle expiry, revocation on logout, deactivation and role change; login rate limit (5 per minute per IP).
- Authorization: deny-by-default global guard; `@Roles` with the role read from the database; resource rules on the
  server (guests see only orders whose tracking tokens they hold; "Served by you" uses the session waiter id).
- CSRF: state-changing requests need an allowlisted `Origin`; CORS allowlist without `*`.
- Input: global ValidationPipe (whitelist, forbid unknown fields), strict DTOs, query allowlists, Prisma parameterized
  queries (tagged-template raw SQL only), NFC name handling.
- Integrity: totals from database prices; atomic, exactly-once stock deduction; conditional state transitions under row
  locks; idempotency keys for stock adjustments; append-only stock ledger; UTC sessions and timestamps (SM-TIME-01).
- Data exposure: allowlisted response fields, `Cache-Control: no-store` on sensitive routes, safe error bodies with
  request ids, no stack traces; per-user frontend caches cleared on sign-out (gcTime 0 for dashboards).
- Headers: Helmet (CSP on the API, nosniff, frame protection), `x-powered-by` off. The frontend loads only same-origin
  scripts (`/theme-init.js` and the bundle; no inline script).
- Images (Maintenance Phase 3): presigned POST into a private staging prefix (exact key, 5 MB, 5 minutes); server-side
  verification and WebP re-encoding of the downloaded bytes; `/me` routes always target the session user; dish and
  logo routes Owner-only; compare-and-set swaps, fenced processing leases, per-user pending limit; no DELETE grant on
  `image_uploads` / `image_cleanup` (retention via a SECURITY DEFINER purge function); private URLs never cached.
- Database privileges (Maintenance Phase 5): `restaurant_app` has no DELETE except recipe links; payments and the stock
  ledger are append-only; orders allow UPDATE only on 14 lifecycle columns; no default privileges on future objects
  and no PUBLIC EXECUTE. `npm run db:verify-privileges -- --target=dev|test` checks the full contract (0 differences
  required after every migration). Rollback: `%USERPROFILE%\rms-maintenance\mp5\mp5-reverse.sql` (approval only).
- Logging: security-relevant events (failed logins, forbidden requests, rejected transitions, administrative actions)
  logged with actor and request id; no passwords, tokens or cookies in logs.

## 6. Testing

`README.md` section 9 lists every suite and its database. F21 results are recorded in `docs/implementation-plan.txt`,
PHASE 21. Final maintenance verification (MP6, 2026-12-26): frontend 417, backend unit 1026, e2e 370, test:db 54,
isolated 167, capacity 3, OWASP Top 10:2025 / API Top 10:2023 matrix, strict-CSP and accessibility sweeps, 8 human
browser checks - see `docs/implementation-plan.txt`, MAINTENANCE PHASE 6.

## 7. Known limitations (current)

- **Order cancellation** covers PENDING orders only (F21 D3). There is no refund: a paid order cannot be cancelled, and an
  order the kitchen has accepted cannot be cancelled in the app.
- **Images (Maintenance Phase 3)**: live AWS is PENDING INFRASTRUCTURE (`docs/s3-integration-contract.md`); verified with
  a loopback fake S3 only. A presigned avatar URL stays usable until it expires (5 minutes) even after a change.
  Kitchen/waiter thumbnails load the published dish image (max 1600 px, lazy) - no separate thumbnail size.
- **Business reporting/export** (former report-generator Lambda) is not implemented; the requirement remains open.
- **Payments**: cash only, one payment per order, no reversal in the app.
- **Real-time**: polling (10 s lists, 30 s dashboards and alerts), no push.
- **QR links on localhost** cannot be opened from a phone; printed QR codes need the public HTTPS origin.
- **Owner self-management**: no UI to create a second Owner or deactivate an Owner.
- **Frontend bundle**: RESOLVED in MP6 - portals load on demand after sign-in (sign-in JS 405 kB, gzip 128 kB).
- **F20 outstanding verification items**: closed in MP6 (hidden tab, first paint, 390 px sales trend, theme consistency,
  reduced motion, contrast, print preview - human-reported PASS 2026-12-26) except: deployment CSP and physical
  phones/tablets on the public HTTPS origin (PENDING INFRASTRUCTURE; browser device emulation is not device testing).
- **Deployment CSP requirement**: `img-src` must allow the public and private S3 bucket origins (MP6 Gate 5: a strict
  test CSP blocked private staff-avatar signed GETs).
- **restaurant_test capacity** is exhausted after MP6; run the guarded refresh (separate approval) before the next
  fixture-producing suite.
- **Staff setup-link race (F21 finding, Low)**: RESOLVED 2026-12-25 - a replaced link is now refused even when the
  replacement commits while its use is in progress (claim after the account lock with an unchanged-expiry check).
- **Kitchen "Mark Ready"**: verified in the browser in MP6 Gate 3.

## 8. Remaining maintenance (approved sequence, each needs its own approval)

| # | Task | Content |
| - | ---- | ------- |
| 1 | Dependency security remediation | **COMPLETED 2026-12-25**: cross-spawn 7.1.2, minimatch 11.0.12 and brace-expansion 5.0.13 are outside every published advisory range; audits 0 (backend, frontend, lambda); no change needed |
| 2 | Lambda/SQS/SES removal | **COMPLETED 2026-12-25**: code, dependency and `notification_outbox` removed; restaurant_test and restaurant_dev migrated (human: verify-roles 24/24, test:db 52/52); F17 closed as dashboard-only. AWS infrastructure cleanup remains human-owned. Scope: permanently remove the application-side email integration (`lambda/low-stock-notifier`, SQS publishers/consumers/DLQ, SES code, e-mail-only DynamoDB deduplication, outbox relay and retries, related dependencies, env vars, scripts, tests and docs) while preserving dashboard low-stock alerts, S3 requirements, migrations and audit records; schema removal needs separate approval; F17 AWS Gate 5 superseded |
| 3 | S3 image management | **COMPLETED 2026-12-25 (application-side scope)**: verified locally (fake S3, restaurant_test); restaurant_dev migrated by the owner (verify-roles 24/24, test:db 53/53); live AWS **PENDING INFRASTRUCTURE** (Terraform, human-owned; `docs/s3-integration-contract.md` section 11). Scope: restaurant logo, dish images, kitchen and waiter profile images; public/private storage; presigned upload/download; RBAC; validation; replace/delete; non-Lambda optimization; staging, verification and promotion; least-privilege AWS access |
| 4 | UI/UX modernization | **COMPLETED 2026-12-25 (application-side scope)**: Restonex brand and Ember & Stone design system, self-hosted Inter/Fraunces and auth photography, compact responsive layouts, collapsible navigation, all four portals modernized, shared UI components; frontend only (no backend logic, migration or infrastructure change). Its open checks were closed in Maintenance Phase 6 (human-reported PASS 2026-12-26); performance (route splitting, on-demand carousel images) completed in MP6 Gate 2 |
| 5 | Database permission hardening and deferred security | **COMPLETED 2026-12-25**: migrated and verified on restaurant_test and restaurant_dev (contract 0 differences, verify-roles 23/23, test:db 54/54), rollback rehearsal, post-MP5 restore check, clean isolated (167/167) + capacity (3/3) run and fresh schema-check (11/11) PASS; PostgreSQL upgrade procedure documented only; restaurant_test needs the guarded refresh before each isolated run. Scope: S-F06-1, S-F07-1, S-F09-1 (DELETE grants; recipe_ingredients DELETE stays required), S-F16-1 (UPDATE on payments); F02 S1 post-migration privilege guard, audit-table immutability, PostgreSQL upgrade procedure, fresh schema-check, backup and restore verification |
| 6 | Final integration, regression and security verification | **COMPLETED 2026-12-26 (application-side scope)**: performance, full suites incl. `test:db`, browser journeys, OWASP matrix, UI/accessibility, 8 human checks PASS. Remaining: live AWS, deployment CSP (S3 origins in img-src), physical devices on HTTPS (PENDING INFRASTRUCTURE), business reporting (separate approval), final roadmap acceptance (human). No production-readiness or security-clearance claim |

Order cancellation (F21 D3) is implemented: `POST /api/v1/orders/:id/cancel`, Owner only, PENDING orders only.

## 9. Troubleshooting

| Symptom | Likely cause and fix |
| ------- | -------------------- |
| API refuses to start: migration credentials present | `MIGRATION_DATABASE_URL`/`SHADOW_DATABASE_URL` leaked into the runtime environment; keep them only in `backend/.env.migrate` |
| API refuses to start: `PUBLIC_WEB_ORIGIN` or `BUSINESS_TIMEZONE` | missing or invalid value in `backend/.env` |
| Every POST returns 403 "Request origin is not allowed." | the browser origin is not in `CORS_ORIGIN` (check port) |
| Page shows "We could not check your session" | API not reachable or the origin is not allowed by CORS; check `VITE_API_BASE_URL` and `CORS_ORIGIN` |
| 429 on sign in | login rate limit (5 per minute per IP); wait a minute |
| 4 backend unit tests fail about the Prisma engine | set `PRISMA_SCHEMA_ENGINE_BINARY` to the verified engine (README section 3) |
| `test:db:isolated` refuses (tables 9000-9999 present) | another fixture uses the reserved range; the demo seed uses 8101-8104 for this reason |
| Kitchen acceptance refused for stock | recipe ingredients are below the required quantity; restock through Stock Adjustments |
| Owner dashboard figures differ from local time | business days use `BUSINESS_TIMEZONE`, not the machine time zone |

## 10. Handover instructions

1. Read this guide, then `README.md`, then the F21 record in `docs/implementation-plan.txt`.
2. Set up locally (README sections 1-3); verify with the suites in README section 9.
3. Optionally load demo data into `restaurant_test` (README section 5.1) and walk the order journey in section 2.
4. Continue with the maintenance sequence in section 8, one approved task at a time, keeping
   `docs/implementation-plan.txt`, `docs/progress-tracker.txt`, `docs/api-endpoints.txt` and `docs/endpoints.txt` current.
5. Git, containerization, infrastructure (AWS, Terraform, Ansible, Vault), CI/CD, production configuration and
   deployment remain with the human developer.
