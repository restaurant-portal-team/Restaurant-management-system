#!/usr/bin/env node
// Verifies the externally supplied Prisma schema engine (PRISMA_SCHEMA_ENGINE_BINARY) against platform-specific
// trusted pins in approved-prisma.json. Lifecycle scripts stay disabled, so Prisma never downloads an engine itself.
// Usage: node tools/prisma-lock/engine-verify.mjs [backend-dir]     (also exported as verifyEngine(backendDir, out))
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto'
import { createRequire } from 'node:module'; import { spawnSync } from 'node:child_process'; import { fileURLToPath } from 'node:url'

const APPROVED = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./approved-prisma.json', import.meta.url)), 'utf8'))
export const ENGINE_COMMIT = APPROVED.engine.commit
// Platform-specific trusted pins (see approved-prisma.json "engine"): any platform without a pin fails closed.
export const ENGINE_PINS = Object.freeze(APPROVED.engine.pins)

const binaryFormat = (buf) => {
  if (buf.length > 64 && buf.readUInt32BE(0) === 0x7f454c46) {
    if (buf[4] !== 2 || buf[5] !== 1) return { format: 'elf-unsupported-class' }
    return { format: 'elf', machine: buf.readUInt16LE(18) }
  }
  if (buf.length > 0x40 && buf.toString('latin1', 0, 2) === 'MZ') {
    const pe = buf.readUInt32LE(0x3c)
    if (pe + 26 > buf.length || buf.toString('latin1', pe, pe + 4) !== 'PE\0\0') return { format: 'mz-without-pe' }
    const machine = buf.readUInt16LE(pe + 4), ch = buf.readUInt16LE(pe + 22), magic = buf.readUInt16LE(pe + 24)
    if (magic !== 0x20b || !(ch & 0x0002) || (ch & 0x2000)) return { format: 'pe-not-64bit-executable', machine }
    return { format: 'pe', machine }
  }
  return { format: 'unknown' }
}

export async function verifyEngine (A, out, env = process.env) {
  // 1. host platform via the approved Prisma detector, then the platform-specific pin
  const rq = createRequire(path.join(A, 'node_modules', '@prisma', 'engines', 'package.json'))
  let gd = path.dirname(rq.resolve('@prisma/get-platform'))
  while (!fs.existsSync(path.join(gd, 'package.json')) && gd !== path.dirname(gd)) gd = path.dirname(gd)
  const gpName = JSON.parse(fs.readFileSync(path.join(gd, 'package.json'), 'utf8')).name
  if (!out(gpName === '@zainab-mujahid/prisma-get-platform', `ENGINE platform detector is the approved @zainab-mujahid/prisma-get-platform (${gpName})`)) return false
  const target = await rq('@prisma/get-platform').getBinaryTargetForCurrentPlatform()
  const pin = Object.hasOwn(ENGINE_PINS, target) ? ENGINE_PINS[target] : null
  if (!out(!!pin, `ENGINE host binary target ${target} has a trusted pin (unsupported platforms fail closed)`)) return false
  if (!out(process.platform === pin.os && process.arch === pin.arch, `ENGINE host ${process.platform}/${process.arch} matches pin ${pin.os}/${pin.arch}`)) return false
  // 2. explicit configuration and file type
  const ENG = env.PRISMA_SCHEMA_ENGINE_BINARY
  if (!out(typeof ENG === 'string' && ENG.length > 0, 'ENGINE PRISMA_SCHEMA_ENGINE_BINARY is explicitly configured')) return false
  if (!out(path.isAbsolute(ENG), 'ENGINE PRISMA_SCHEMA_ENGINE_BINARY is an absolute path')) return false
  let st = null; try { st = fs.lstatSync(ENG) } catch { st = null }
  if (!out(!!st && st.isFile() && !st.isSymbolicLink(), 'ENGINE binary exists as a regular file (not a symlink)')) return false
  // 3. format and architecture before hashing/execution
  const buf = fs.readFileSync(ENG); const bf = binaryFormat(buf)
  if (!out(bf.format === pin.format, `ENGINE binary format ${bf.format} matches pinned ${pin.format}`)) return false
  if (!out(bf.machine === pin.machine, `ENGINE architecture machine=0x${(bf.machine ?? 0).toString(16)} matches pinned 0x${pin.machine.toString(16)}`)) return false
  // 4. integrity
  const h = crypto.createHash('sha256').update(buf).digest('hex'); console.log(`ENGINE target=${target} sha256=${h}`)
  if (!out(h === pin.sha256, `ENGINE sha256 matches the trusted ${target} pin`)) return false
  // 5. commit: approved package metadata and the binary's own report (executed only after the hash matched)
  const ev = JSON.parse(fs.readFileSync(path.join(A, 'node_modules', '@prisma', 'engines', 'package.json'), 'utf8'))
  if (!out(ev.name === '@zainab-mujahid/prisma-engines' && (ev.dependencies?.['@prisma/engines-version'] || '').endsWith('.' + ENGINE_COMMIT), 'ENGINE pinned commit equals the approved @prisma/engines engines-version commit')) return false
  const r = spawnSync(ENG, ['--version'], { encoding: 'utf8', timeout: 20000, windowsHide: true, env: pin.os === 'win32' ? { SystemRoot: env.SystemRoot } : { PATH: '/usr/bin:/bin' } })
  return out(r.status === 0 && (r.stdout || '').trim() === `schema-engine-cli ${ENGINE_COMMIT}`, `ENGINE reports commit ${ENGINE_COMMIT} (got ${JSON.stringify((r.stdout || '').trim())})`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 3) { console.log('usage: node engine-verify.mjs [backend-dir]'); process.exit(2) }
  let fail = 0; const out = (ok, m) => { console.log((ok ? 'PASS ' : 'FAIL ') + m); if (!ok) fail++; return ok }
  try { await verifyEngine(path.resolve(process.argv[2] ?? '.'), out) } catch (e) { out(false, `engine verifier error: ${e.code || ''} ${String(e.message).split('\n')[0]}`) }
  console.log(fail ? `ENGINE-VERIFY-FAIL (${fail})` : 'ENGINE-VERIFY-PASS'); process.exit(fail ? 1 : 0)
}
