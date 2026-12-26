/**
 * OFFLINE regression tests for the S-DEP-3 installed-tree checks in tools/prisma-lock/verify-install.mjs.
 * Uses fake node_modules trees in a temporary directory: no installation, no Prisma, no engine, no database.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BACKEND_ROOT } from './migration-env.ts';

type Out = (ok: boolean, message: string) => boolean;
interface VerifyInstallModule {
  checkInstalledPinned: (backendDir: string, approved: unknown, out: Out) => void;
}
interface Approved {
  lockfile: { overridePins: Record<string, { version: string }> };
  pinnedDependencyPolicy?: unknown;
}

const TOOLS = join(BACKEND_ROOT, 'tools', 'prisma-lock');
const VERIFY_INSTALL = join(TOOLS, 'verify-install.mjs');
const APPROVED = JSON.parse(readFileSync(join(TOOLS, 'approved-prisma.json'), 'utf8')) as Approved;
const pinned = (name: string): string => {
  const pin = APPROVED.lockfile.overridePins[name];
  if (!pin) throw new Error(`no approved pin for ${name}`);
  return pin.version;
};

let mod: VerifyInstallModule;
beforeAll(async () => {
  // Importing must not run the CLI (a process.exit here would end the test run).
  mod = (await import(/* @vite-ignore */ pathToFileURL(VERIFY_INSTALL).href)) as VerifyInstallModule;
});

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'rms-verify-install-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Writes a fake package (manifest + CommonJS entry) at a node_modules location below the temp root. */
function fakePackage(location: string, name: string, version: string): void {
  const dir = join(root, ...location.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, main: 'index.js' }));
  writeFileSync(join(dir, 'index.js'), 'module.exports = {};\n');
}
function compliantTree(): void {
  fakePackage('node_modules/prisma', '@zainab-mujahid/prisma', '7.10.1-security.1');
  fakePackage('node_modules/mysql2', 'mysql2', pinned('mysql2'));
  fakePackage('node_modules/sql-escaper', 'sql-escaper', pinned('sql-escaper'));
}
function check(approved: unknown = APPROVED): { failed: string[]; all: string[] } {
  const results: [boolean, string][] = [];
  mod.checkInstalledPinned(root, approved, (ok, message) => {
    results.push([ok, message]);
    return ok;
  });
  return { failed: results.filter(([ok]) => !ok).map(([, m]) => m), all: results.map(([, m]) => m) };
}

describe('checkInstalledPinned (S-DEP-3 installed tree)', () => {
  it('approves the compliant tree and resolves both packages from their approved consumers', () => {
    compliantTree();
    const { failed, all } = check();
    expect(failed).toEqual([]);
    expect(all).toContain(`runtime resolution of mysql2 from node_modules/prisma: mysql2@${pinned('mysql2')} (node_modules/mysql2/package.json)`);
    expect(all).toContain(
      `runtime resolution of sql-escaper from node_modules/mysql2: sql-escaper@${pinned('sql-escaper')} (node_modules/sql-escaper/package.json)`,
    );
  });

  it('states that only manifests are compared (no claim of file content verification)', () => {
    compliantTree();
    expect(check().all.join('\n')).toMatch(/manifest identity only, file contents not hashed here/);
  });

  it('rejects a nested vulnerable mysql2 that Prisma would load instead of the approved copy', () => {
    compliantTree();
    fakePackage('node_modules/prisma/node_modules/mysql2', 'mysql2', '3.24.4');
    const failed = check().failed.join('\n');
    expect(failed).toMatch(/mysql2: installed only at node_modules\/mysql2 \(found: node_modules\/mysql2, node_modules\/prisma\/node_modules\/mysql2\)/);
    expect(failed).toMatch(/runtime resolution of mysql2 from node_modules\/prisma: mysql2@3\.24\.4 \(node_modules\/prisma\/node_modules\/mysql2/);
  });

  it('rejects a wrong version at the approved placement', () => {
    compliantTree();
    fakePackage('node_modules/sql-escaper', 'sql-escaper', '1.7.0');
    const failed = check().failed.join('\n');
    expect(failed).toMatch(/node_modules\/sql-escaper manifest is sql-escaper@1\.7\.0/);
    expect(failed).toMatch(/runtime resolution of sql-escaper from node_modules\/mysql2: sql-escaper@1\.7\.0/);
  });

  it('rejects a different package installed under the approved name', () => {
    compliantTree();
    fakePackage('node_modules/mysql2', 'mysql2-fork', pinned('mysql2'));
    expect(check().failed.join('\n')).toMatch(/node_modules\/mysql2 manifest is mysql2-fork@/);
  });

  it('rejects a missing approved placement', () => {
    fakePackage('node_modules/prisma', '@zainab-mujahid/prisma', '7.10.1-security.1');
    fakePackage('node_modules/mysql2', 'mysql2', pinned('mysql2'));
    const failed = check().failed.join('\n');
    expect(failed).toMatch(/sql-escaper: installed only at node_modules\/sql-escaper \(found: none\)/);
    expect(failed).toMatch(/node_modules\/sql-escaper manifest is missing/);
    expect(failed).toMatch(/runtime resolution of sql-escaper from node_modules\/mysql2: UNRESOLVABLE/);
  });

  it('fails closed without a policy', () => {
    compliantTree();
    const noPolicy = structuredClone(APPROVED);
    delete noPolicy.pinnedDependencyPolicy;
    expect(check(noPolicy).failed).toEqual(['pinned dependency policy present in approved-prisma.json']);
  });
});

describe('verify-install.mjs CLI (exit codes and markers)', () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [VERIFY_INSTALL, ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
      // No PRISMA_SCHEMA_ENGINE_BINARY: the run must fail before any engine could be executed.
      env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' },
    });

  it('exits 1 with the FAIL marker and no PASS marker for a tree without an installation', () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'empty', version: '0.0.0' }));
    const r = run(root);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^FAIL node_modules\/prisma installed$/m);
    expect(r.stdout).toMatch(/^PRISMA-INSTALL-VERIFY-FAIL \(\d+\)$/m);
    expect(r.stdout).not.toMatch(/PRISMA-INSTALL-VERIFY-PASS/);
  });

  it('exits 2 for a usage error', () => {
    expect(run(root, 'extra').status).toBe(2);
  });
});
