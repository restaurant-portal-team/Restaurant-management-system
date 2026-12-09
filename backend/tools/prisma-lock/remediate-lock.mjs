#!/usr/bin/env node
// Controlled package-lock.json remediation for the GitHub Packages peerDependenciesMeta defect.
// Node.js port of the validated Python implementation; trusted data comes from approved-prisma.json.
//
// Fixed scope (not configurable):
//   * restore peerDependenciesMeta on approved @zainab-mujahid/* lock entries, copied verbatim from approved-prisma.json;
//   * remove exactly node_modules/better-sqlite3 and node_modules/node-addon-api, and only when nothing requires them.
//
// Usage: node tools/prisma-lock/remediate-lock.mjs check|apply [package-lock.json] [--out <path>]
//   check : read-only.  exit 0 = compliant, 3 = remediation needed, 1 = FAIL
//   apply : exit 0 = written (or nothing to do), 1 = FAIL (nothing written)
// After apply, normalise dependency flags in a SEPARATE explicit step:
//   npm install --package-lock-only --ignore-scripts --offline
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const MANIFEST_PATH = fileURLToPath(new URL('./approved-prisma.json', import.meta.url))
const LOCK_TOP_KEYS = ['name', 'version', 'lockfileVersion', 'requires', 'packages']

export class Fail extends Error {
  constructor (code, detail) { super(`${code}: ${detail}`); this.code = code }
}
const fail = (code, detail) => { throw new Fail(code, detail) }

// order-insensitive deep equality for plain JSON values (Python dict equality semantics)
const canon = v => Array.isArray(v) ? `[${v.map(canon).join(',')}]`
  : (v && typeof v === 'object') ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`
    : JSON.stringify(v)
export const same = (a, b) => canon(a) === canon(b)

export function loadApproved (file = MANIFEST_PATH) {
  const m = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (m.schema !== 'rms/prisma-lock-approved' || m.schemaVersion !== 1) fail('MANIFEST_INVALID', 'unexpected schema')
  const names = Object.keys(m.packages)
  if (names.length !== 8 || !names.every(n => n.startsWith(m.release.scope + '/') && m.packages[n].version === m.release.version)) {
    fail('MANIFEST_INVALID', 'expected exactly 8 approved packages in scope at the release version')
  }
  return m
}

const lastName = loc => loc.split('node_modules/').pop()

function resolve (packages, loc, name) {
  let p = loc
  for (;;) {
    const cand = (p ? p + '/' : '') + 'node_modules/' + name
    if (Object.hasOwn(packages, cand)) return cand
    if (!p) return null
    p = p.includes('/node_modules/') ? p.slice(0, p.lastIndexOf('/node_modules/')) : ''
  }
}

function requiredEdges (loc, e) {
  const edges = []
  for (const f of ['dependencies', 'optionalDependencies', ...(loc === '' ? ['devDependencies'] : [])]) {
    for (const n of Object.keys(e[f] || {})) edges.push([n, f])
  }
  const meta = e.peerDependenciesMeta || {}
  for (const n of Object.keys(e.peerDependencies || {})) if (!meta[n]?.optional) edges.push([n, 'peer'])
  return edges
}

export function reachable (packages) {
  const seen = new Set(['']); const stack = ['']; const unresolved = []
  while (stack.length) {
    const loc = stack.pop()
    for (const [name, kind] of requiredEdges(loc, packages[loc])) {
      const r = resolve(packages, loc, name)
      if (r === null) { if (kind === 'dependencies' || kind === 'devDependencies') unresolved.push(`${loc || '<root>'} -> ${name}`); continue }
      if (!seen.has(r)) { seen.add(r); stack.push(r) }
    }
  }
  return { seen, unresolved }
}

// Strict UTF-8 read: invalid byte sequences fail instead of being silently replaced.
export function readLockText (file) {
  const buf = fs.readFileSync(file)
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf) } catch { fail('JSON_INVALID', 'lockfile is not valid UTF-8') }
}

// Pure function: returns { output, report } or throws Fail. Never writes.
export function remediate (raw, approved) {
  if (raw.includes('\r\n')) fail('UNSUPPORTED_LOCKFILE', 'CRLF line endings')
  let lock
  try { lock = JSON.parse(raw) } catch (e) { fail('JSON_INVALID', String(e.message).split('\n')[0]) }
  if (JSON.stringify(lock, null, 2) + '\n' !== raw) fail('NONCANONICAL_LOCKFILE', 'input is not in npm canonical form (or has duplicate keys); refusing to rewrite unrelated content')
  if (!lock || typeof lock !== 'object' || Array.isArray(lock) || !same(Object.keys(lock), LOCK_TOP_KEYS) ||
      JSON.stringify(Object.keys(lock)) !== JSON.stringify(LOCK_TOP_KEYS) || lock.lockfileVersion !== 3 || lock.requires !== true) {
    fail('UNSUPPORTED_LOCKFILE', `top-level keys ${JSON.stringify(Object.keys(lock || {}))} lockfileVersion=${lock?.lockfileVersion}`)
  }
  const packages = lock.packages
  if (!Object.hasOwn(packages, '')) fail('UNSUPPORTED_LOCKFILE', 'missing root entry')
  for (const [k, v] of Object.entries(packages)) if (v.link || v.inBundle) fail('UNSUPPORTED_LOCKFILE', `link/inBundle entry ${k}`)

  const scope = approved.release.scope + '/'
  const report = []; const seenIds = new Set()
  // 1. approved Prisma entries
  for (const loc of Object.keys(packages)) {
    const e = packages[loc]; const name = e.name
    if (!(typeof name === 'string' && name.startsWith(scope))) {
      if (lastName(loc).startsWith(scope)) fail('UNEXPECTED_PRIVATE_ENTRY', loc)
      continue
    }
    const a = Object.hasOwn(approved.packages, name) && approved.packages[name].version === e.version ? approved.packages[name] : null
    if (!a) fail('UNAPPROVED_VERSION', `${loc} ${name}@${e.version}`)
    if (e.integrity !== a.integrity) fail('INTEGRITY_MISMATCH', `${loc} ${name}`)
    if (lastName(loc) === name) fail('ALIAS_MISSING', `${loc} is not installed under an npm alias`)
    for (const f of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      if (!same(e[f] || {}, a[f] || {})) fail('DECLARATION_MISMATCH', `${loc} ${f} differs from approved metadata`)
    }
    const want = a.peerDependenciesMeta; const have = e.peerDependenciesMeta
    if (want === undefined) {
      if (have !== undefined) fail('META_MISMATCH', `${loc} has peerDependenciesMeta absent from approved metadata`)
    } else if (have === undefined) {
      if (!Object.hasOwn(e, 'peerDependencies')) fail('META_MISMATCH', `${loc} has no peerDependencies to attach meta to`)
      const next = {}
      for (const [k, v] of Object.entries(e)) { next[k] = v; if (k === 'peerDependencies') next.peerDependenciesMeta = structuredClone(want) }
      packages[loc] = next
      report.push(`RESTORE ${loc} (${name}) peerDependenciesMeta=${canon(want)}`)
    } else if (!same(have, want)) fail('META_MISMATCH', `${loc} peerDependenciesMeta differs from approved metadata`)
    seenIds.add(name)
  }
  const expected = Object.keys(approved.packages)
  const missing = expected.filter(n => !seenIds.has(n)).sort(); const extra = [...seenIds].filter(n => !expected.includes(n)).sort()
  if (missing.length || extra.length) fail('GRAPH_MISMATCH', `approved package set differs: missing=${JSON.stringify(missing)} unexpected=${JSON.stringify(extra)}`)

  // 2. targets: fixed top-level paths only, removed only when unreachable after restoration
  const targets = approved.lockfile.remediationTargets; const targetNames = new Set(targets.map(lastName))
  for (const loc of Object.keys(packages)) if (loc && targetNames.has(lastName(loc)) && !targets.includes(loc)) fail('GRAPH_MISMATCH', `unexpected target location ${loc}`)
  const { seen, unresolved } = reachable(packages)
  if (unresolved.length) fail('GRAPH_MISMATCH', `unresolved required dependencies: ${JSON.stringify(unresolved.slice(0, 5))}`)
  const orphans = Object.keys(packages).filter(k => !seen.has(k)).sort()
  const present = targets.filter(t => Object.hasOwn(packages, t))
  for (const t of present) {
    if (seen.has(t)) fail('TARGET_REQUIRED', `${t} is required by the dependency graph; refusing to remove`)
    if (packages[t].peer !== true) fail('GRAPH_MISMATCH', `${t} is not flagged as a peer-only install`)
  }
  if (JSON.stringify(orphans) !== JSON.stringify([...present].sort())) fail('GRAPH_MISMATCH', `unexpected unreferenced entries ${JSON.stringify(orphans.filter(o => !present.includes(o)))}`)
  for (const t of present) { report.push(`REMOVE  ${t}@${packages[t].version} (unreferenced after restoration)`); delete packages[t] }

  return { output: JSON.stringify(lock, null, 2) + '\n', report }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2)
  let lockPath = 'package-lock.json'; let outPath = null
  if (rest.length && rest[0] !== '--out') lockPath = rest.shift()
  if (rest.length === 2 && rest[0] === '--out') { outPath = rest[1]; rest.length = 0 }
  if (!['check', 'apply'].includes(mode) || rest.length) {
    console.log('usage: node remediate-lock.mjs check|apply [package-lock.json] [--out <path>]'); process.exit(2)
  }
  outPath = outPath ?? lockPath
  let raw, res
  try {
    raw = readLockText(lockPath)
    res = remediate(raw, loadApproved())
  } catch (e) {
    console.log(e instanceof Fail ? `FAIL ${e.message}` : `FAIL TOOL_ERROR: ${e.code || ''} ${String(e.message).split('\n')[0]}`)
    console.log('REMEDIATION-FAIL nothing written'); process.exit(1)
  }
  const { createHash } = await import('node:crypto'); const sha = s => createHash('sha256').update(s, 'utf8').digest('hex')
  console.log(`input  sha256=${sha(raw)}`); for (const r of res.report) console.log(r)
  console.log(`output sha256=${sha(res.output)} changes=${res.report.length}`)
  if (mode === 'check') { console.log(res.report.length ? 'REMEDIATION-CHECK-NEEDED' : 'REMEDIATION-CHECK-COMPLIANT'); process.exit(res.report.length ? 3 : 0) }
  if (!res.report.length && path.resolve(outPath) === path.resolve(lockPath)) { console.log('REMEDIATION-APPLY-NOOP'); process.exit(0) }
  if (path.resolve(outPath) !== path.resolve(lockPath) && fs.existsSync(outPath)) { console.log(`FAIL OUTPUT_EXISTS: ${outPath}`); process.exit(1) }
  const tmp = outPath + '.remediate-tmp'
  fs.writeFileSync(tmp, res.output, { flag: 'wx', mode: 0o644 })
  fs.renameSync(tmp, outPath)
  console.log('REMEDIATION-APPLIED'); process.exit(0)
}
