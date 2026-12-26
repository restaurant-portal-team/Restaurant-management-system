# prisma-lock: patched Prisma integration guard

RMS uses a privately published, security-patched Prisma build (`@zainab-mujahid/*@7.10.1-security.1`,
fixes GHSA-7589-6fvf-x4pw: `effect` 3.20.0 → 3.22.1) through npm aliases (`prisma`, `@prisma/client`).
GitHub Packages omits `peerDependenciesMeta` from its registry metadata, so npm treats Prisma's optional
peers as required and adds `better-sqlite3` + `node-addon-api`. These tools keep the lockfile correct and
verify every install. Zero dependencies; Node.js ≥ 22.18 and npm 11.16.0; tested with native Windows and Linux Node.js.

| File | Purpose | Modifies files? |
|---|---|---|
| `approved-prisma.json` | Trusted pins: 8 approved packages, 10 lockfile placements, integrity, peer metadata, aliases, overrides, pinned dependency policy (S-DEP-3), engine pins | – |
| `verify-lock.mjs` | Lockfile gate, runs **before** `npm ci` | No |
| `verify-install.mjs` | Installed-tree gate (+ engine + `npm ls --all`), runs **after** install and `prisma generate` | No |
| `engine-verify.mjs` | Verifies `PRISMA_SCHEMA_ENGINE_BINARY` against platform pins | No |
| `remediate-lock.mjs` | Repairs the lockfile; `check` is read-only, `apply` only on explicit request | `apply` only |

## Normal install (developers and CI)

```sh
cd backend
node tools/prisma-lock/verify-lock.mjs                 # must print PRISMA-LOCK-VERIFY-PASS
npm ci --ignore-scripts --no-audit --no-fund           # lifecycle scripts disabled; no online audit
# set PRISMA_SCHEMA_ENGINE_BINARY to the absolute path of the verified engine for this platform (see below)
node tools/prisma-lock/engine-verify.mjs                # must print ENGINE-VERIFY-PASS
node node_modules/prisma/build/index.js generate      # verified local Prisma CLI (never npx, see below)
node tools/prisma-lock/verify-install.mjs              # must print PRISMA-INSTALL-VERIFY-PASS
```

Run Prisma only through the installed local CLI `node node_modules/prisma/build/index.js`, never through `npx`
(which may resolve or download a different package). Before executing it, the CLI must exist and its package integrity
must be verified: `verify-lock.mjs` has approved the lockfile integrity values, `npm ci --ignore-scripts` has installed
exactly those tarballs (npm rejects integrity mismatches), and `node_modules/prisma/package.json` must identify
`@zainab-mujahid/prisma` version `7.10.1-security.1`. If any of these is missing or different, stop.
`verify-install.mjs` then re-verifies the whole installed tree after generation.

Set the variable only for the shell or job that needs it, for example
PowerShell `$env:PRISMA_SCHEMA_ENGINE_BINARY = 'C:\path\to\schema-engine.exe'`, bash
`export PRISMA_SCHEMA_ENGINE_BINARY=/path/to/schema-engine`. Never run `npm install` without
`--ignore-scripts`, and never let Prisma download an engine itself.

Any FAIL stops the workflow. Verification never repairs anything.

## When remediation is needed

Only when `verify-lock.mjs` reports "remediation needed". That happens after:
explicitly (re)installing `prisma` / `@prisma/client`, a Prisma upgrade, or regenerating `package-lock.json`.
Ordinary add/update/remove of unrelated packages keeps the corrected graph.

```sh
node tools/prisma-lock/remediate-lock.mjs check        # read-only; exit 3 = needed
node tools/prisma-lock/remediate-lock.mjs apply        # restores peer metadata, removes the two unwanted peers
npm install --package-lock-only --ignore-scripts --offline --no-audit --no-fund   # separate explicit step: npm recomputes dep flags
node tools/prisma-lock/verify-lock.mjs
```

`apply` fails closed (and writes nothing) on unexpected versions, integrity, aliases, declarations,
graph shape, CRLF or non-canonical lockfiles, and refuses to remove `better-sqlite3` if anything requires it.
Never run remediation automatically (postinstall, app start, Docker build or CI).

## Reviewing dependency changes

`verify-lock.mjs` checks only Prisma-related invariants (private entries, aliases, overrides, `effect`,
retained upstream `@prisma/driver-adapter-utils` / `@prisma/debug`, unwanted peers), so unrelated packages can
change normally. Unrelated lockfile changes are reviewed in the pull request (diff; `npm audit` only after an
explicit disclosure decision, because it sends the dependency tree, including the private `@zainab-mujahid` package
names and versions, to the registry's audit service), and
`npm ls --all` must stay clean. The strict whole-lockfile allow-list used for the integration checkpoint is
not part of this tooling. `.npmrc` sets `save-exact=true` so new specifiers are exact.

## Temporary scoped override (SM-02, 2026-12-11)

`package.json` carries a fifth, temporary override `"@nestjs/cli": { "minimatch": "11.0.12" }`: @nestjs/cli 12.0.15
pins minimatch 11.0.9, affected by GHSA-3924-r96c-gp9w. It is authorized in `approved-prisma.json`
(`lockfile.packageJsonOverrides` and `lockfile.overridePins.minimatch`, integrity from the public registry), so
`verify-lock.mjs` keeps failing closed on any other override set. Remove the override and both manifest entries
together once an official @nestjs/cli release depends on minimatch >= 11.0.10, then re-run the full verification.

## Pinned dependency policy (S-DEP-3, mysql2 SQL injection fix)

The private `@zainab-mujahid/prisma` 7.10.1-security.1 declares the exact dependency `mysql2: 3.24.4`, affected by
GHSA-f763-mv98-7rv9 / CVE-2026-139877 (HIGH; mysql2 <= 3.24.6, first patched 3.25.0). RMS uses PostgreSQL and
never loads mysql2 (the Prisma CLI imports it only for MySQL datasources), but the vulnerable package is still in the
tree, so it is remediated, not dismissed. Two global overrides set the effective versions: `"mysql2": "3.27.0"`
and `"sql-escaper": "1.10.5"` (mysql2 3.27.0 requires sql-escaper ^1.10.0; the earlier SM-01 pin 1.7.0 only
prevented an unrelated transitive upgrade and had no advisory reason).

Declared versus effective: the published package metadata is immutable and is NOT modified. The lockfile entry
`node_modules/prisma` and the installed `node_modules/prisma/package.json` keep declaring `mysql2: 3.24.4` (the
approved `packages` metadata and the existing declaration checks still require exactly that); only npm's effective
resolution (`node_modules/mysql2`) changes. `approved-prisma.json` records the overrides
(`lockfile.packageJsonOverrides`), the exact pins with registry URL and integrity (`lockfile.overridePins`) and the
policy (`pinnedDependencyPolicy`: approved placements, the only allowed consumers, the declared specification kept by
the consumer and a minimum version per package).

`verify-lock.mjs` fails when, for mysql2 or sql-escaper: the override differs from the pin; the pin is below the floor
or not from `registry.npmjs.org` with sha512 integrity; any lockfile instance (also nested, or an alias of the name)
exists outside the approved placement; an instance differs from the pinned version, integrity or resolved URL, or is
below the floor (mysql2 >= 3.25.0); a package other than the approved consumer (or the root) declares it; or the
Prisma entry no longer declares the published `mysql2: 3.24.4`. `verify-install.mjs` fails when a copy is installed
outside the approved placement, the installed manifest name or version differs, or runtime resolution from the
consumer (mysql2 from `node_modules/prisma`, sql-escaper from `node_modules/mysql2`) reaches another package. It
compares manifests only and does not hash installed files: content integrity rests on `npm ci` verifying each tarball
against the pinned lockfile integrity.

Remove both overrides, their pins and the policy entries together only when a newly published and approved patched
Prisma release itself depends on mysql2 >= 3.25.0, then re-run the full verification.

Limitation: `overridePins` are checked only at the root path `node_modules/<name>`, except for the packages in
`pinnedDependencyPolicy` (all placements checked). A nested copy such as
`node_modules/@nestjs/cli/node_modules/minimatch` is not detected by these tools; review the lockfile delta (every
`minimatch` entry must be 11.0.12) and `npm ls minimatch --all` whenever dependencies change.

## Prisma upgrade

1. Build, assess and publish the new patched release (outside RMS); record its tarball checksums.
2. Regenerate `approved-prisma.json` with the generator kept in the private release record, from the new release record and tarballs (versions, integrity,
   declarations, peer metadata, placements, engine commit) and review the diff in a pull request.
3. Obtain and verify the engine for every supported platform, update `engine.pins`.
4. Update the two alias specifiers, install, remediate if needed, run the full workflow above.

## Engine

Lifecycle scripts are disabled, so the schema engine comes from `PRISMA_SCHEMA_ENGINE_BINARY` (absolute path).
`engine-verify.mjs` detects the platform with the approved `@prisma/get-platform`, requires a pin for it
(unsupported platforms fail closed), then checks host OS/arch, regular file, format (ELF/PE), CPU
architecture, SHA-256, approved commit and the binary's own `--version` (run only after the hash matches).

| Prisma target | Format | SHA-256 |
|---|---|---|
| `debian-openssl-3.0.x` (Linux x64, glibc, OpenSSL 3) | ELF x86-64 | `7116e002…311f` |
| `windows` (x64) | PE32+ AMD64 | `e6c4bb89…ea4a` |

Download source: `https://binaries.prisma.sh/all_commits/<commit>/<target>/schema-engine[.exe].gz` (pinned in the
manifest). Binaries are not stored in this repository. Alpine (`linux-musl-*`), ARM64 and macOS have no pins yet
and fail closed until an engine is downloaded, verified and pinned.

## Docker / CI/CD (future, not implemented)

Use `npm ci --ignore-scripts --no-audit --no-fund` with the committed lockfile, run `verify-lock.mjs` before it and
`verify-install.mjs` after `prisma generate`, provide the pinned engine through a build secret or verified
artifact (not by download during the build) with `PRISMA_SCHEMA_ENGINE_BINARY`, and use npm 11.16.0.
Base images need the matching Prisma target (Debian/Ubuntu glibc with OpenSSL 3 for the current Linux pin).

## Private registry authentication

`.npmrc` maps only the `@zainab-mujahid` scope to `https://npm.pkg.github.com/`. Tokens never go into the
repository: developers use their user-level npm config; CI uses a read-only (`read:packages`) secret injected at
run time. These tools never read credentials or contact a registry.

## Reverting the patched Prisma integration

Revert the integration commits: the two alias specifiers in `package.json`, `package-lock.json`, the `.npmrc`
scope/save-exact lines and `tools/prisma-lock/`. Then:

1. `npm ci --ignore-scripts --no-audit --no-fund` with the restored lockfile (lifecycle scripts stay disabled, so no engine is downloaded).
2. Provide a schema engine verified for the RESTORED version: its commit must equal the restored
   `@prisma/engines-version`, and its checksum must be verified before use; set `PRISMA_SCHEMA_ENGINE_BINARY` to it.
3. Confirm `node_modules/prisma/package.json` is the restored upstream version, then generate with the local CLI:
   `node node_modules/prisma/build/index.js generate` (never `npx`).

After the revert, `tools/prisma-lock/` (`verify-lock.mjs`, `verify-install.mjs`, `engine-verify.mjs`,
`approved-prisma.json`) no longer exists in the tree, and its pins describe only the patched release, so it cannot verify
the restored version; that verification needs its own approved procedure. Application code imports `prisma` /
`@prisma/client` by the same names, so no business logic, migration, database or infrastructure change is needed.
Reverting reintroduces GHSA-7589-6fvf-x4pw and needs an explicit risk decision.

## Known limitations

- Engine trust is a same-origin checksum (binary and `.sha256` both from binaries.prisma.sh) confirmed by
  earlier separate downloads; no signature, attestation or Authenticode signature (Windows binary is unsigned).
- Package trust rests on the pinned integrity values and the private release process; no independent provenance.
- Installed files are not hashed by these tools; `verify-install.mjs` compares manifests and resolution only.
- The CLI checks run only when the script is the entry point; a run counts only if it prints its PASS marker.
- `npm ls --all` does not flag a leftover `better-sqlite3` in an old tree; `verify-install.mjs` does.
- npm 11 may only warn (not fail) on an incompatible optional peer; `npm ls --all` in `verify-install.mjs` fails closed.
