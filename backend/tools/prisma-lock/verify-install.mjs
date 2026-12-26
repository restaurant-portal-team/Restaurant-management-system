#!/usr/bin/env node
// Installed-tree verification, run AFTER `npm ci --ignore-scripts` and `prisma generate`.
// Requires PRISMA_SCHEMA_ENGINE_BINARY (see engine-verify.mjs). Does not modify anything.
// Usage: node tools/prisma-lock/verify-install.mjs [backend-dir]      exit 0 = PASS, 1 = FAIL
// Also exports checkInstalledPinned(backendDir, approved, out) (S-DEP-3 pinned dependency policy, installed tree).
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadApproved, same } from './remediate-lock.mjs'
import { verifyEngine } from './engine-verify.mjs'

const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8'))
const nmIn = (A, loc) => path.join(A, ...loc.split('/'))

function pkgOf (entry) {
  let d = path.dirname(entry)
  while (d !== path.dirname(d)) { const p = path.join(d, 'package.json'); if (fs.existsSync(p)) { const j = readJson(p); if (j.name && j.version) return [j, p] } d = path.dirname(d) }
  return [null, null]
}
const resolveIn = (A, req, d) => { try { const [j, p] = pkgOf(req.resolve(d)); return j ? { id: `${j.name}@${j.version}`, rel: path.relative(A, p).split(path.sep).join('/') } : { id: 'unknown' } } catch (e) { return { id: `UNRESOLVABLE ${e.code}` } } }

function findDirs (A, root, names, depth = 0, found = []) {
  if (depth > 12 || !fs.existsSync(root)) return found
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.isSymbolicLink()) continue
    const p = path.join(root, ent.name)
    if (ent.name.startsWith('@')) { findDirs(A, p, names, depth, found); continue }
    if (names.includes(ent.name)) found.push(path.relative(A, p).split(path.sep).join('/'))
    findDirs(A, path.join(p, 'node_modules'), names, depth + 1, found)
  }
  return found
}

// S-DEP-3 pinned dependencies on disk (approved-prisma.json "pinnedDependencyPolicy" + "lockfile.overridePins").
// Checks placements (no nested or extra copies), the installed manifest identity and the runtime resolution from
// every approved consumer. It does NOT hash installed file contents: content integrity rests on npm ci verifying
// each tarball against the lockfile integrity, which verify-lock.mjs pins to the approved values.
export function checkInstalledPinned (A, ap, out) {
  const pol = ap?.pinnedDependencyPolicy; const pins = ap?.lockfile?.overridePins
  if (!out(!!pol && typeof pol.packages === 'object' && pol.packages !== null && Object.keys(pol.packages).length > 0, 'pinned dependency policy present in approved-prisma.json')) return
  for (const [name, rule] of Object.entries(pol.packages)) {
    const pin = pins?.[name]
    if (!out(!!pin && Array.isArray(rule?.placements) && Array.isArray(rule?.requiredBy), `${name}: approved pin and placement rule present`)) continue
    const dirs = findDirs(A, path.join(A, 'node_modules'), [name]).sort()
    out(same(dirs, [...rule.placements].sort()), `${name}: installed only at ${rule.placements.join(', ')} (found: ${dirs.join(', ') || 'none'})`)
    for (const loc of rule.placements) {
      const f = path.join(nmIn(A, loc), 'package.json')
      const j = fs.existsSync(f) ? readJson(f) : null
      out(!!j && j.name === name && j.version === pin.version,
        `${loc} manifest is ${j ? `${j.name}@${j.version}` : 'missing'} (approved ${pin.version}; manifest identity only, file contents not hashed here)`)
    }
    for (const from of rule.requiredBy) {
      const r = resolveIn(A, createRequire(path.join(nmIn(A, from), 'package.json')), name)
      out(r.id === `${name}@${pin.version}` && rule.placements.some(p => r.rel === `${p}/package.json`),
        `runtime resolution of ${name} from ${from}: ${r.id} (${r.rel ?? 'n/a'})`)
    }
  }
}

async function main () {
  if (process.argv.length > 3) { console.log('usage: node verify-install.mjs [backend-dir]'); process.exit(2) }
  const A = path.resolve(process.argv[2] ?? '.')
  let fail = 0; const out = (ok, m) => { console.log((ok ? 'PASS ' : 'FAIL ') + m); if (!ok) fail++; return ok }
  const nm = loc => nmIn(A, loc)
  const resolveFrom = (req, d) => resolveIn(A, req, d)

  try {
    const ap = loadApproved(); const L = ap.lockfile
    // 1. every approved placement on disk carries the approved identity and declarations (closes the trust loop:
    //    npm ci verified the tarball integrity; this proves the pinned peer metadata equals the installed manifest)
    for (const [loc, n] of Object.entries(L.privatePlacements)) {
      const f = path.join(nm(loc), 'package.json'); const a = ap.packages[n]
      if (!out(fs.existsSync(f), `${loc} installed`)) continue
      const j = readJson(f)
      out(j.name === n && j.version === a.version && ['dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta'].every(k => same(j[k] || {}, a[k] || {})),
        `${loc} on disk is ${j.name}@${j.version} with approved dependency and peer metadata`)
    }
    // 2. no unwanted peers or upstream fallback on disk
    const bad = findDirs(A, path.join(A, 'node_modules'), L.forbiddenPackages)
    out(bad.length === 0, `no ${L.forbiddenPackages.join(' / ')} installed${bad.length ? ': ' + bad.join(', ') : ''}`)
    for (const n of ['prisma', '@prisma/client', '@prisma/config', '@prisma/engines']) {
      const j = readJson(path.join(nm('node_modules/' + n), 'package.json'))
      out(j.name.startsWith(ap.release.scope + '/') && j.version === ap.release.version, `installed ${n} is ${j.name}@${j.version}`)
    }
    // 3. runtime resolution (as in the original strict verifier)
    for (const from of ['prisma', '@prisma/config']) {
      const r = resolveFrom(createRequire(path.join(nm('node_modules/' + from), 'package.json')), 'effect/package.json')
      out(r.id === `effect@${L.effectVersion}`, `runtime resolution of effect from ${from}: ${r.id} (${r.rel})`)
    }
    const adq = createRequire(path.join(nm('node_modules/@prisma/adapter-pg'), 'package.json'))
    const dau = resolveFrom(adq, '@prisma/driver-adapter-utils'); const daPin = L.retainedUpstream['node_modules/@prisma/driver-adapter-utils']
    out(dau.id === `@prisma/driver-adapter-utils@${daPin.version}`, `adapter-pg resolves upstream driver-adapter-utils ${daPin.version} (${dau.id})`)
    const dbg = resolveFrom(createRequire(path.join(nm('node_modules/@prisma/driver-adapter-utils'), 'package.json')), '@prisma/debug')
    out(dbg.id === `@prisma/debug@${L.retainedUpstream['node_modules/@prisma/debug'].version}` && dbg.rel === 'node_modules/@prisma/debug/package.json', `driver-adapter-utils resolves top-level upstream @prisma/debug (${dbg.id})`)
    const lockPg = readJson(path.join(A, 'package-lock.json')).packages['node_modules/pg']
    const pgr = resolveFrom(adq, 'pg'); out(!!lockPg && pgr.id === `pg@${lockPg.version}` && pgr.rel === 'node_modules/pg/package.json', `adapter-pg resolves the locked top-level pg ${lockPg?.version} (${pgr.id})`)
    const rq = createRequire(path.join(A, 'package.json'))
    for (const d of ['@prisma/client', '@prisma/adapter-pg']) console.log(`INFO backend resolves ${d} -> ${resolveFrom(rq, d).id}`)
    // 3b. S-DEP-3 pinned dependencies (mysql2 from prisma, sql-escaper from mysql2)
    checkInstalledPinned(A, ap, out)
    // 4. verified external engine (platform-specific pins; unsupported platforms fail closed)
    await verifyEngine(A, out)
    // 5. generated client present (generate first with the local CLI and the verified engine:
    //    node node_modules/prisma/build/index.js generate; never npx)
    out(fs.existsSync(path.join(A, 'src', 'generated', 'prisma', 'client.ts')), 'Prisma Client generated (src/generated/prisma/client.ts)')
    // 6. npm's own installed-tree gate: invalid peers, missing or extraneous packages fail
    const cli = [process.env.npm_execpath, path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')].find(p => p && /npm-cli\.js$/.test(p) && fs.existsSync(p))
    if (out(!!cli, 'npm CLI located next to this Node.js runtime')) {
      const v = spawnSync(process.execPath, [cli, '--version'], { cwd: A, encoding: 'utf8' }).stdout?.trim()
      out(v === ap.tooling.npmVersion, `npm version ${v} equals approved ${ap.tooling.npmVersion}`)
      const ls = spawnSync(process.execPath, [cli, 'ls', '--all', '--offline'], { cwd: A, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      const problems = `${ls.stdout || ''}\n${ls.stderr || ''}`.split('\n').filter(l => /\b(invalid|extraneous|missing|ELSPROBLEMS)\b/.test(l)).slice(0, 5)
      out(ls.status === 0, `npm ls --all reports no invalid, missing or extraneous packages${problems.length ? ': ' + problems.map(s => s.trim()).join(' | ') : ''}`)
    }
  } catch (e) {
    out(false, `verify-install error: ${e.code || ''} ${String(e.message).split('\n')[0]}`)
  }
  console.log(fail ? `PRISMA-INSTALL-VERIFY-FAIL (${fail})` : 'PRISMA-INSTALL-VERIFY-PASS'); process.exit(fail ? 1 : 0)
}

// Entry-point detection (realpath; case-insensitive on Windows) so the CLI never silently skips its checks.
const invokedDirectly = () => {
  try {
    const a = fs.realpathSync(path.resolve(process.argv[1] ?? '')); const b = fs.realpathSync(fileURLToPath(import.meta.url))
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  } catch { return false }
}

if (invokedDirectly()) await main()
