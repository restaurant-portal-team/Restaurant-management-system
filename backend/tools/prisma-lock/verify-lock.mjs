#!/usr/bin/env node
// Read-only lockfile verification for the patched Prisma integration. Runs BEFORE npm ci (no node_modules needed).
// Usage: node tools/prisma-lock/verify-lock.mjs [backend-dir]      exit 0 = PASS, 1 = FAIL
// Also exports checkPinnedDependencies(packages, approved) (pure; S-DEP-3 pinned dependency policy).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadApproved, readLockText, remediate, reachable, same, Fail } from './remediate-lock.mjs'

const lastName = loc => loc.split('node_modules/').pop()
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v)
const hostOf = u => { try { return new URL(u).host } catch { return 'invalid' } }
// Plain release versions only (x.y.z); anything else (prerelease, range, tag, missing) fails closed.
const parseVersion = v => { const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(typeof v === 'string' ? v : ''); return m ? m.slice(1).map(Number) : null }
export function versionAtLeast (v, min) {
  const a = parseVersion(v); const b = parseVersion(min)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return true
}

// S-DEP-3 pinned dependency policy (approved-prisma.json "pinnedDependencyPolicy" + "lockfile.overridePins").
// Pure: returns [ok, message] results, never throws for lockfile content. Declared dependencies (the immutable
// published metadata of the consumer) are checked separately from the effective overridden resolution.
export function checkPinnedDependencies (packages, approved) {
  const res = []; const out = (ok, m) => { res.push([!!ok, m]); return !!ok }
  const L = approved?.lockfile; const pol = approved?.pinnedDependencyPolicy
  if (!out(isObj(pol) && isObj(pol.packages) && Object.keys(pol.packages).length > 0 && typeof pol.allowedRegistryHost === 'string' && pol.allowedRegistryHost.length > 0,
    'pinned dependency policy present in approved-prisma.json')) return res
  if (!out(isObj(packages) && isObj(packages['']), 'lockfile has a root entry for the pinned dependency policy')) return res
  const all = Object.entries(packages)
  const deps = v => ({ ...(v.dependencies || {}), ...(v.optionalDependencies || {}), ...(v.peerDependencies || {}), ...(v.devDependencies || {}) })
  for (const [name, rule] of Object.entries(pol.packages)) {
    const pin = L?.overridePins?.[name]
    if (!out(isObj(rule) && Array.isArray(rule.placements) && rule.placements.length > 0 && Array.isArray(rule.requiredBy) && isObj(rule.declaredBy) && parseVersion(rule.minimumVersion),
      `${name}: pinned dependency rule is complete (placements, requiredBy, declaredBy, minimumVersion)`)) continue
    if (!out(isObj(pin) && L.packageJsonOverrides?.[name] === pin.version, `${name}: global override "${L?.packageJsonOverrides?.[name]}" equals the approved pin ${pin?.version}`)) continue
    out(hostOf(pin.resolved) === pol.allowedRegistryHost && String(pin.resolved).startsWith(`https://${pol.allowedRegistryHost}/`) && /^sha512-/.test(pin.integrity || ''),
      `${name}: approved pin uses https://${pol.allowedRegistryHost} and a sha512 integrity`)
    out(versionAtLeast(pin.version, rule.minimumVersion), `${name}: approved pin ${pin.version} is not below the floor ${rule.minimumVersion} (${rule.minimumReason})`)
    // effective resolution: every instance, under its own install name or as an alias of it, at an approved placement
    const inst = all.filter(([k, v]) => k && (lastName(k) === name || v.name === name))
    const locs = inst.map(([k]) => k).sort()
    out(same(locs, [...rule.placements].sort()), `${name}: lockfile placements are exactly ${rule.placements.join(', ')} (found: ${locs.join(', ') || 'none'})`)
    for (const [k, v] of inst) {
      out(lastName(k) === name && v.name === undefined && v.version === pin.version && v.integrity === pin.integrity && v.resolved === pin.resolved && hostOf(v.resolved) === pol.allowedRegistryHost,
        `${k}: ${name}@${v.version} has the approved version, integrity and resolved URL (${hostOf(v.resolved)}), not an alias`)
      out(versionAtLeast(v.version, rule.minimumVersion), `${k}: ${name}@${v.version} is not below the security floor ${rule.minimumVersion}`)
    }
    // consumers: every lockfile entry (root included) that declares the dependency
    const consumers = all.filter(([, v]) => Object.hasOwn(deps(v), name)).map(([k]) => k || '<root>').sort()
    out(same(consumers, [...rule.requiredBy].sort()), `${name}: required only by ${rule.requiredBy.join(', ')} (found: ${consumers.join(', ') || 'none'})`)
    // declared (immutable published metadata) vs effective (override)
    for (const [k, spec] of Object.entries(rule.declaredBy)) {
      out(packages[k]?.dependencies?.[name] === spec,
        `${k} keeps its published declaration ${name} "${spec}" (immutable metadata; effective ${name} ${pin.version} comes from the override)`)
    }
  }
  return res
}

function main () {
  if (process.argv.length > 3) { console.log('usage: node verify-lock.mjs [backend-dir]'); process.exit(2) }
  const A = path.resolve(process.argv[2] ?? '.')
  let fail = 0; const out = (ok, m) => { console.log((ok ? 'PASS ' : 'FAIL ') + m); if (!ok) fail++; return ok }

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
      const v = P[k]; const a = ap.packages[n]
      const host = hostOf(v.resolved)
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

    // 6. S-DEP-3 pinned dependencies (mysql2, sql-escaper): placement, version floor, integrity, registry, consumers
    for (const [ok, m] of checkPinnedDependencies(P, ap)) out(ok, m)
    for (const [k] of pk.filter(([, v]) => v.hasInstallScript)) console.log(`INFO install script (must stay disabled: npm ci --ignore-scripts): ${k}`)
  } catch (e) {
    out(false, `verify-lock error: ${e.code || ''} ${String(e.message).split('\n')[0]}`)
  }
  console.log(fail ? `PRISMA-LOCK-VERIFY-FAIL (${fail})` : 'PRISMA-LOCK-VERIFY-PASS'); process.exit(fail ? 1 : 0)
}

// Entry-point detection (realpath; case-insensitive on Windows) so the CLI never silently skips its checks.
const invokedDirectly = () => {
  try {
    const a = fs.realpathSync(path.resolve(process.argv[1] ?? '')); const b = fs.realpathSync(fileURLToPath(import.meta.url))
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  } catch { return false }
}

if (invokedDirectly()) main()
