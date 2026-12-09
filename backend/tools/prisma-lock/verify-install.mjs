#!/usr/bin/env node
// Installed-tree verification, run AFTER `npm ci --ignore-scripts` and `prisma generate`.
// Requires PRISMA_SCHEMA_ENGINE_BINARY (see engine-verify.mjs). Does not modify anything.
// Usage: node tools/prisma-lock/verify-install.mjs [backend-dir]      exit 0 = PASS, 1 = FAIL
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { loadApproved, same } from './remediate-lock.mjs'
import { verifyEngine } from './engine-verify.mjs'

if (process.argv.length > 3) { console.log('usage: node verify-install.mjs [backend-dir]'); process.exit(2) }
const A = path.resolve(process.argv[2] ?? '.')
let fail = 0; const out = (ok, m) => { console.log((ok ? 'PASS ' : 'FAIL ') + m); if (!ok) fail++; return ok }
const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8'))
const nm = loc => path.join(A, ...loc.split('/'))

function pkgOf (entry) {
  let d = path.dirname(entry)
  while (d !== path.dirname(d)) { const p = path.join(d, 'package.json'); if (fs.existsSync(p)) { const j = readJson(p); if (j.name && j.version) return [j, p] } d = path.dirname(d) }
  return [null, null]
}
const resolveFrom = (req, d) => { try { const [j, p] = pkgOf(req.resolve(d)); return j ? { id: `${j.name}@${j.version}`, rel: path.relative(A, p).split(path.sep).join('/') } : { id: 'unknown' } } catch (e) { return { id: `UNRESOLVABLE ${e.code}` } } }

function findDirs (root, names, depth = 0, found = []) {
  if (depth > 12 || !fs.existsSync(root)) return found
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.isSymbolicLink()) continue
    const p = path.join(root, ent.name)
    if (ent.name.startsWith('@')) { findDirs(p, names, depth, found); continue }
    if (names.includes(ent.name)) found.push(path.relative(A, p).split(path.sep).join('/'))
    findDirs(path.join(p, 'node_modules'), names, depth + 1, found)
  }
  return found
}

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
  const bad = findDirs(path.join(A, 'node_modules'), L.forbiddenPackages)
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
  // 4. verified external engine (platform-specific pins; unsupported platforms fail closed)
  await verifyEngine(A, out)
  // 5. generated client present (run `npx prisma generate` with the verified engine first)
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
