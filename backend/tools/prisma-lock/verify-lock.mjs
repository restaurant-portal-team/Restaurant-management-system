#!/usr/bin/env node
// Read-only lockfile verification for the patched Prisma integration. Runs BEFORE npm ci (no node_modules needed).
// Usage: node tools/prisma-lock/verify-lock.mjs [backend-dir]      exit 0 = PASS, 1 = FAIL
import fs from 'node:fs'
import path from 'node:path'
import { loadApproved, readLockText, remediate, reachable, same, Fail } from './remediate-lock.mjs'

if (process.argv.length > 3) { console.log('usage: node verify-lock.mjs [backend-dir]'); process.exit(2) }
const A = path.resolve(process.argv[2] ?? '.')
let fail = 0; const out = (ok, m) => { console.log((ok ? 'PASS ' : 'FAIL ') + m); if (!ok) fail++; return ok }
const lastName = loc => loc.split('node_modules/').pop()

try {
  const ap = loadApproved(); const L = ap.lockfile; const scope = ap.release.scope + '/'
  const raw = readLockText(path.join(A, 'package-lock.json'))
  const pkg = JSON.parse(fs.readFileSync(path.join(A, 'package.json'), 'utf8'))

  // 1. remediation invariants (identity, integrity, aliases, declarations, peer metadata, graph, unwanted peers)
  let rem = null
  try { rem = remediate(raw, ap) } catch (e) { if (!(e instanceof Fail)) throw e; out(false, `lockfile invariants: ${e.message}`) }
  if (rem) out(rem.report.length === 0, `lockfile invariants hold, no remediation needed${rem.report.length ? ': ' + rem.report.join('; ') : ''}`)

  const lock = JSON.parse(raw); const P = lock.packages; const pk = Object.entries(P).filter(([k]) => k)
  // 2. exact private placements, approved identity, registry host
  const priv = Object.fromEntries(pk.filter(([, v]) => (v.name || '').startsWith(scope)).map(([k, v]) => [k, v.name]))
  out(same(priv, L.privatePlacements), `private lockfile entries are exactly the ${Object.keys(L.privatePlacements).length} approved placements (${Object.keys(priv).length} found)`)
  for (const [k, n] of Object.entries(priv)) {
    const v = P[k]; const a = ap.packages[n]; let host = 'invalid'
    try { host = new URL(v.resolved).host } catch { host = 'invalid' }
    out(!!a && v.version === a.version && v.integrity === a.integrity && host === ap.release.registryHost,
      `${k} -> ${n}@${v.version} integrity approved, resolved from ${host}`)
  }
  out(Object.keys(ap.packages).every(n => Object.values(priv).includes(n)), `all ${Object.keys(ap.packages).length} unique approved packages present (published but unused: ${Object.keys(ap.publishedButNotUsedByRms).join(', ')})`)

  // 3. root alias specifiers (exact), package.json overrides and override pins
  for (const [field, specs] of Object.entries(L.rootSpecs)) {
    for (const [n, spec] of Object.entries(specs)) {
      out(pkg[field]?.[n] === spec && P[''][field]?.[n] === spec, `${field}.${n} is exactly "${spec}" in package.json and lockfile root`)
    }
  }
  out(same(pkg.overrides || {}, L.packageJsonOverrides) && same(P[''].overrides || pkg.overrides || {}, L.packageJsonOverrides), `package.json overrides equal approved ${JSON.stringify(L.packageJsonOverrides)}`)
  for (const [n, pin] of Object.entries(L.overridePins)) {
    const v = P['node_modules/' + n]
    out(!!v && v.version === pin.version && v.integrity === pin.integrity && v.resolved === pin.resolved, `override-pinned ${n}@${v?.version} matches approved version/integrity/resolved`)
  }

  // 4. retained upstream Prisma packages used by @prisma/adapter-pg (as in the original strict verifier)
  const reqs = name => pk.filter(([, v]) => name in { ...(v.dependencies || {}), ...(v.optionalDependencies || {}), ...(v.peerDependencies || {}) }).map(([k]) => k).sort()
  for (const [k, pin] of Object.entries(L.retainedUpstream)) {
    const v = P[k]; out(!!v && !v.name && v.version === pin.version && v.integrity === pin.integrity && v.resolved === pin.resolved, `${k} is upstream ${pin.version} with approved integrity/resolved`)
  }
  out(same(reqs('@prisma/driver-adapter-utils'), L.retainedUpstreamRequiredBy['@prisma/driver-adapter-utils']), `upstream @prisma/driver-adapter-utils required only by ${reqs('@prisma/driver-adapter-utils').join(', ')}`)
  const dbgReq = reqs('@prisma/debug').filter(k => !k.includes('@prisma/engines') && !k.includes('@prisma/fetch-engine') && !k.includes('@prisma/get-platform'))
  out(same(dbgReq, L.retainedUpstreamRequiredBy['@prisma/debug']), `top-level upstream @prisma/debug required (outside patched subtrees) only by ${dbgReq.join(', ')}`)

  // 5. remediated dependency, no upstream fallback, no unwanted peers
  const eff = pk.filter(([k]) => lastName(k) === 'effect')
  out(eff.length >= 1 && eff.every(([, v]) => v.version === L.effectVersion), `every effect instance is ${L.effectVersion} (${eff.map(([k, v]) => `${k}@${v.version}`).join(', ')})`)
  const up = pk.filter(([k, v]) => L.mustBePrivateInstallNames.includes(lastName(k)) && !(v.name || '').startsWith(scope))
  out(up.length === 0, `no upstream fallback for ${L.mustBePrivateInstallNames.join(', ')}${up.length ? ': ' + up.map(([k, v]) => `${k}@${v.version}`).join(', ') : ''}`)
  const bad = pk.filter(([k]) => L.forbiddenPackages.includes(lastName(k)))
  out(bad.length === 0, `no ${L.forbiddenPackages.join(' / ')} anywhere in the lockfile${bad.length ? ': ' + bad.map(([k]) => k).join(', ') : ''}`)
  const { unresolved } = reachable(P)
  out(unresolved.length === 0, 'every required dependency in the lockfile resolves')
  for (const [k, v] of pk.filter(([, v]) => v.hasInstallScript)) console.log(`INFO install script (must stay disabled: npm ci --ignore-scripts): ${k}`)
} catch (e) {
  out(false, `verify-lock error: ${e.code || ''} ${String(e.message).split('\n')[0]}`)
}
console.log(fail ? `PRISMA-LOCK-VERIFY-FAIL (${fail})` : 'PRISMA-LOCK-VERIFY-PASS'); process.exit(fail ? 1 : 0)
