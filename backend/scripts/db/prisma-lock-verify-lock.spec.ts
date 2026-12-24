/**
 * OFFLINE regression tests for the S-DEP-3 pinned dependency policy in tools/prisma-lock/verify-lock.mjs
 * (mysql2 / sql-escaper). No network, no installation, no Prisma, no database. The CLI tests run the verifier on
 * temporary copies of package.json and package-lock.json; the repository files are never modified.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BACKEND_ROOT } from './migration-env.ts';

interface LockEntry {
  name?: string;
  version?: string;
  resolved?: string;
  integrity?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}
type LockPackages = Record<string, LockEntry>;
interface Pin {
  version: string;
  integrity: string;
  resolved: string;
}
interface Approved {
  lockfile: { packageJsonOverrides: Record<string, unknown>; overridePins: Record<string, Pin> };
  pinnedDependencyPolicy?: {
    packages: Record<string, { declaredBy: Record<string, string>; minimumVersion: string }>;
  };
}
type Result = [boolean, string];
interface VerifyLockModule {
  checkPinnedDependencies: (packages: unknown, approved: unknown) => Result[];
  versionAtLeast: (version: unknown, minimum: unknown) => boolean;
}

const TOOLS = join(BACKEND_ROOT, 'tools', 'prisma-lock');
const VERIFY_LOCK = join(TOOLS, 'verify-lock.mjs');
const readJson = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));
const APPROVED = readJson(join(TOOLS, 'approved-prisma.json')) as Approved;

let mod: VerifyLockModule;
beforeAll(async () => {
  // Importing must not run the CLI (a process.exit here would end the test run).
  mod = (await import(/* @vite-ignore */ pathToFileURL(VERIFY_LOCK).href)) as VerifyLockModule;
});

const pinOf = (name: string): Pin => {
  const pin = APPROVED.lockfile.overridePins[name];
  if (!pin) throw new Error(`no approved pin for ${name}`);
  return pin;
};
const entry = (packages: LockPackages, key: string): LockEntry => {
  const value = packages[key];
  if (!value) throw new Error(`missing lockfile entry ${key}`);
  return value;
};

/** Minimal compliant lockfile packages for the policy (effective mysql2/sql-escaper from the overrides). */
function baseline(): LockPackages {
  const mysql = pinOf('mysql2');
  const escaper = pinOf('sql-escaper');
  return {
    '': {
      name: 'restaurant-portal-backend',
      dependencies: { pg: '^8.23.1' },
      devDependencies: { prisma: 'npm:@zainab-mujahid/prisma@7.10.1-security.1' },
    },
    'node_modules/prisma': {
      name: '@zainab-mujahid/prisma',
      version: '7.10.1-security.1',
      dependencies: { effect: '3.22.1', mysql2: '3.24.4' },
    },
    'node_modules/mysql2': {
      version: mysql.version,
      resolved: mysql.resolved,
      integrity: mysql.integrity,
      dependencies: { 'lru.min': '^1.1.5', 'sql-escaper': '^1.10.0' },
      peerDependencies: { '@types/node': '>= 8' },
    },
    'node_modules/sql-escaper': { version: escaper.version, resolved: escaper.resolved, integrity: escaper.integrity },
    'node_modules/lru.min': { version: '1.1.5' },
  };
}
const failures = (packages: unknown, approved: unknown = APPROVED): string[] =>
  mod.checkPinnedDependencies(packages, approved).filter(([ok]) => !ok).map(([, message]) => message);

describe('versionAtLeast (security floor comparison)', () => {
  it('compares plain x.y.z release versions numerically', () => {
    expect(mod.versionAtLeast('3.27.0', '3.25.0')).toBe(true);
    expect(mod.versionAtLeast('3.25.0', '3.25.0')).toBe(true);
    expect(mod.versionAtLeast('3.24.6', '3.25.0')).toBe(false);
    expect(mod.versionAtLeast('3.100.0', '3.25.0')).toBe(true);
    expect(mod.versionAtLeast('1.9.9', '1.10.0')).toBe(false);
  });

  it('fails closed for prereleases, ranges, tags and missing values', () => {
    for (const bad of ['3.27.1-canary.a172182', '^3.27.0', 'latest', '', undefined, null, 3]) {
      expect(mod.versionAtLeast(bad, '3.25.0')).toBe(false);
    }
    expect(mod.versionAtLeast('3.27.0', 'x')).toBe(false);
  });
});

describe('checkPinnedDependencies (S-DEP-3 lockfile policy)', () => {
  it('approves the compliant baseline and checks both pinned packages', () => {
    const results = mod.checkPinnedDependencies(baseline(), APPROVED);
    expect(failures(baseline())).toEqual([]);
    const text = results.map(([, message]) => message).join('\n');
    expect(text).toMatch(/mysql2: required only by node_modules\/prisma/);
    expect(text).toMatch(/sql-escaper: required only by node_modules\/mysql2/);
    expect(text).toMatch(/node_modules\/prisma keeps its published declaration mysql2 "3\.24\.4"/);
  });

  it('keeps the immutable published Prisma declaration (3.24.4) apart from the effective pin', () => {
    const policy = APPROVED.pinnedDependencyPolicy?.packages.mysql2;
    expect(policy?.declaredBy).toEqual({ 'node_modules/prisma': '3.24.4' });
    expect(pinOf('mysql2').version).toBe('3.27.0');
    expect(APPROVED.lockfile.packageJsonOverrides).toMatchObject({ mysql2: '3.27.0', 'sql-escaper': '1.10.5' });
  });

  it('rejects the vulnerable mysql2 3.24.4 at the approved placement', () => {
    const packages = baseline();
    Object.assign(entry(packages, 'node_modules/mysql2'), {
      version: '3.24.4',
      resolved: 'https://registry.npmjs.org/mysql2/-/mysql2-3.24.4.tgz',
      integrity: 'sha512-A2olluVlj0mvgyIRRISMEzXc51m+21mRtcMVjJyIpt2GG98+XrC9m9HzsqcMsX2LcnfccJvY5NB22g8fENBnOA==',
    });
    const failed = failures(packages).join('\n');
    expect(failed).toMatch(/node_modules\/mysql2: mysql2@3\.24\.4 has the approved version/);
    expect(failed).toMatch(/mysql2@3\.24\.4 is not below the security floor 3\.25\.0/);
  });

  it('rejects an unexpected nested mysql2 copy', () => {
    const packages = baseline();
    packages['node_modules/@prisma/dev/node_modules/mysql2'] = { ...entry(packages, 'node_modules/mysql2') };
    expect(failures(packages).join('\n')).toMatch(/mysql2: lockfile placements are exactly node_modules\/mysql2/);
  });

  it('rejects mysql2 installed under another name through an alias', () => {
    const packages = baseline();
    packages['node_modules/not-mysql'] = { ...entry(packages, 'node_modules/mysql2'), name: 'mysql2' };
    const failed = failures(packages).join('\n');
    expect(failed).toMatch(/lockfile placements are exactly node_modules\/mysql2/);
    expect(failed).toMatch(/node_modules\/not-mysql: .*not an alias/);
  });

  it('rejects a wrong registry URL', () => {
    const packages = baseline();
    entry(packages, 'node_modules/mysql2').resolved = 'https://registry.example.invalid/mysql2/-/mysql2-3.27.0.tgz';
    expect(failures(packages).join('\n')).toMatch(/node_modules\/mysql2: mysql2@3\.27\.0 has the approved version, integrity/);
  });

  it('rejects an incorrect integrity value', () => {
    const packages = baseline();
    entry(packages, 'node_modules/sql-escaper').integrity = 'sha512-AAAA';
    expect(failures(packages).join('\n')).toMatch(/node_modules\/sql-escaper: sql-escaper@1\.10\.5 has the approved version/);
  });

  it('rejects sql-escaper 1.7.0 and a nested sql-escaper copy', () => {
    const old = baseline();
    Object.assign(entry(old, 'node_modules/sql-escaper'), {
      version: '1.7.0',
      resolved: 'https://registry.npmjs.org/sql-escaper/-/sql-escaper-1.7.0.tgz',
    });
    expect(failures(old).join('\n')).toMatch(/sql-escaper@1\.7\.0 is not below the security floor 1\.10\.0/);
    const nested = baseline();
    nested['node_modules/mysql2/node_modules/sql-escaper'] = { ...entry(nested, 'node_modules/sql-escaper') };
    expect(failures(nested).join('\n')).toMatch(/sql-escaper: lockfile placements are exactly node_modules\/sql-escaper/);
  });

  it('rejects unexpected consumers, including a direct root dependency', () => {
    const other = baseline();
    other['node_modules/some-orm'] = { version: '1.0.0', dependencies: { mysql2: '^3.0.0' } };
    expect(failures(other).join('\n')).toMatch(/mysql2: required only by node_modules\/prisma \(found: node_modules\/prisma, node_modules\/some-orm\)/);
    const root = baseline();
    entry(root, '').dependencies = { mysql2: '3.27.0' };
    expect(failures(root).join('\n')).toMatch(/mysql2: required only by node_modules\/prisma \(found: <root>/);
    const peer = baseline();
    peer['node_modules/some-adapter'] = { version: '1.0.0', peerDependencies: { 'sql-escaper': '*' } };
    expect(failures(peer).join('\n')).toMatch(/sql-escaper: required only by node_modules\/mysql2 \(found: .*some-adapter/);
  });

  it('rejects a changed Prisma declaration (published metadata must not be rewritten)', () => {
    const packages = baseline();
    entry(packages, 'node_modules/prisma').dependencies = { effect: '3.22.1', mysql2: '3.27.0' };
    expect(failures(packages).join('\n')).toMatch(/node_modules\/prisma keeps its published declaration mysql2 "3\.24\.4"/);
  });

  it('rejects an override that differs from the approved pin', () => {
    const approved = structuredClone(APPROVED);
    approved.lockfile.packageJsonOverrides.mysql2 = '3.26.7';
    expect(failures(baseline(), approved).join('\n')).toMatch(/mysql2: global override "3\.26\.7" equals the approved pin 3\.27\.0/);
  });

  it('rejects a manifest tampered back to the vulnerable version (security floor)', () => {
    const approved = structuredClone(APPROVED);
    approved.lockfile.packageJsonOverrides.mysql2 = '3.24.4';
    approved.lockfile.overridePins.mysql2 = {
      version: '3.24.4',
      resolved: 'https://registry.npmjs.org/mysql2/-/mysql2-3.24.4.tgz',
      integrity: 'sha512-A2olluVlj0mvgyIRRISMEzXc51m+21mRtcMVjJyIpt2GG98+XrC9m9HzsqcMsX2LcnfccJvY5NB22g8fENBnOA==',
    };
    const packages = baseline();
    Object.assign(entry(packages, 'node_modules/mysql2'), approved.lockfile.overridePins.mysql2);
    const failed = failures(packages, approved).join('\n');
    expect(failed).toMatch(/mysql2: approved pin 3\.24\.4 is not below the floor 3\.25\.0/);
    expect(failed).toMatch(/mysql2@3\.24\.4 is not below the security floor 3\.25\.0/);
  });

  it('rejects a prerelease version even when pin, override and lockfile agree', () => {
    const approved = structuredClone(APPROVED);
    const canary = { ...pinOf('mysql2'), version: '3.27.1-canary.a172182' };
    approved.lockfile.packageJsonOverrides.mysql2 = canary.version;
    approved.lockfile.overridePins.mysql2 = canary;
    const packages = baseline();
    entry(packages, 'node_modules/mysql2').version = canary.version;
    expect(failures(packages, approved).join('\n')).toMatch(/is not below the security floor 3\.25\.0/);
  });

  it('fails closed without a policy, with an incomplete rule or without a lockfile root', () => {
    const noPolicy = structuredClone(APPROVED);
    delete noPolicy.pinnedDependencyPolicy;
    expect(failures(baseline(), noPolicy)).toEqual(['pinned dependency policy present in approved-prisma.json']);
    const incomplete = structuredClone(APPROVED) as unknown as { pinnedDependencyPolicy: { packages: Record<string, unknown> } };
    incomplete.pinnedDependencyPolicy.packages.mysql2 = { placements: [] };
    expect(failures(baseline(), incomplete).join('\n')).toMatch(/mysql2: pinned dependency rule is complete/);
    expect(failures({ 'node_modules/mysql2': {} })).toEqual(['lockfile has a root entry for the pinned dependency policy']);
  });

  it('accepts the committed package-lock.json', () => {
    const lock = readJson(join(BACKEND_ROOT, 'package-lock.json')) as { packages: LockPackages };
    expect(failures(lock.packages)).toEqual([]);
  });
});

describe('verify-lock.mjs CLI (exit codes and markers)', () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'rms-verify-lock-')));
    writeFileSync(join(dir, 'package.json'), readFileSync(join(BACKEND_ROOT, 'package.json')));
    writeFileSync(join(dir, 'package-lock.json'), readFileSync(join(BACKEND_ROOT, 'package-lock.json')));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (...args: string[]) =>
    spawnSync(process.execPath, [VERIFY_LOCK, ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
      env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' },
    });
  const rewriteLock = (change: (packages: LockPackages) => void) => {
    const file = join(dir, 'package-lock.json');
    const lock = readJson(file) as { packages: LockPackages };
    change(lock.packages);
    writeFileSync(file, JSON.stringify(lock, null, 2) + '\n'); // npm canonical form, as the verifier requires
  };

  it('exits 0 and prints PRISMA-LOCK-VERIFY-PASS for the committed lockfile', () => {
    const r = run(dir);
    expect(r.stdout).not.toMatch(/^FAIL /m);
    expect(r.stdout.trim().split('\n').at(-1)).toBe('PRISMA-LOCK-VERIFY-PASS');
    expect(r.status).toBe(0);
  });

  it('exits 1 with the FAIL marker when mysql2 is the vulnerable 3.24.4', () => {
    rewriteLock((packages) => {
      Object.assign(entry(packages, 'node_modules/mysql2'), {
        version: '3.24.4',
        resolved: 'https://registry.npmjs.org/mysql2/-/mysql2-3.24.4.tgz',
        integrity: 'sha512-A2olluVlj0mvgyIRRISMEzXc51m+21mRtcMVjJyIpt2GG98+XrC9m9HzsqcMsX2LcnfccJvY5NB22g8fENBnOA==',
      });
    });
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^FAIL .*mysql2@3\.24\.4 is not below the security floor 3\.25\.0/m);
    expect(r.stdout).toMatch(/^PRISMA-LOCK-VERIFY-FAIL \(\d+\)$/m);
    expect(r.stdout).not.toMatch(/PRISMA-LOCK-VERIFY-PASS/);
  });

  it('exits 1 for a nested mysql2 copy', () => {
    rewriteLock((packages) => {
      packages['node_modules/@prisma/dev/node_modules/mysql2'] = { ...entry(packages, 'node_modules/mysql2') };
    });
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^FAIL mysql2: lockfile placements are exactly node_modules\/mysql2/m);
  });

  it('exits 1 when package.json no longer carries the approved overrides', () => {
    const file = join(dir, 'package.json');
    const pkg = readJson(file) as { overrides: Record<string, unknown> };
    pkg.overrides['sql-escaper'] = '1.7.0';
    writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
    const r = run(dir);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^FAIL package\.json overrides equal approved/m);
  });

  it('exits 1 when the lockfile is missing and 2 for a usage error', () => {
    rmSync(join(dir, 'package-lock.json'));
    const missing = run(dir);
    expect(missing.status).toBe(1);
    expect(missing.stdout).toMatch(/PRISMA-LOCK-VERIFY-FAIL/);
    expect(run(dir, 'extra').status).toBe(2);
  });
});
