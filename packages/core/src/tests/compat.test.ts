import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkUpgradeCompat } from '../index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..', '..', '..');
const sampleApp = join(repoRoot, 'fixtures', 'sample-app');
const fixtureRegistry = join(repoRoot, 'fixtures', 'registry');

async function snapshotDir(dir: string): Promise<Map<string, { mtimeMs: number; content: string }>> {
  const result = new Map<string, { mtimeMs: number; content: string }>();
  async function walk(cur: string): Promise<void> {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const s = await stat(full);
        const content = await readFile(full, 'utf8');
        result.set(full, { mtimeMs: s.mtimeMs, content });
      }
    }
  }
  await walk(dir);
  return result;
}

describe('checkUpgradeCompat', () => {
  it('returns compatible for a safe minor upgrade', async () => {
    const res = await checkUpgradeCompat(
      { package: 'acme-core', targetVersion: '1.5.0', cwd: sampleApp },
      { fixtureRegistryDir: fixtureRegistry, nodeVersion: '22.13.0' },
    );

    assert.equal(res.status, 'compatible');
    assert.equal(res.currentVersion, '1.4.0');
    assert.equal(res.resolvedTargetVersion, '1.5.0');
    assert.equal(res.blockers.length, 0);
    assert.equal(res.peerConflicts.length, 0);
  });

  it('detects both target_requires_local and local_requires_target peer conflicts', async () => {
    const res = await checkUpgradeCompat(
      { package: 'acme-core', targetVersion: '2.0.0', cwd: sampleApp },
      { fixtureRegistryDir: fixtureRegistry, nodeVersion: '22.13.0' },
    );

    assert.equal(res.status, 'conflict');
    assert.equal(res.resolvedTargetVersion, '2.0.0');

    const targetNeedsTheme = res.peerConflicts.find(
      (c) =>
        c.direction === 'target_requires_local' &&
        c.sourcePackage === 'acme-core' &&
        c.peerPackage === 'acme-theme',
    );
    assert.ok(targetNeedsTheme, 'expected target_requires_local conflict for acme-theme');

    const reactNeedsCore = res.peerConflicts.find(
      (c) =>
        c.direction === 'local_requires_target' &&
        c.sourcePackage === 'acme-react' &&
        c.peerPackage === 'acme-core',
    );
    assert.ok(reactNeedsCore, 'expected local_requires_target conflict for acme-react');

    const themeNeedsCore = res.peerConflicts.find(
      (c) =>
        c.direction === 'local_requires_target' &&
        c.sourcePackage === 'acme-theme' &&
        c.peerPackage === 'acme-core',
    );
    assert.ok(themeNeedsCore, 'expected local_requires_target conflict for acme-theme');
  });

  it('flags engine blockers when engines.node is incompatible', async () => {
    const res = await checkUpgradeCompat(
      { package: 'acme-core', targetVersion: '3.0.0', cwd: sampleApp },
      { fixtureRegistryDir: fixtureRegistry, nodeVersion: '22.13.0' },
    );

    assert.equal(res.status, 'conflict');
    assert.ok(
      res.blockers.some((b) => b.kind === 'engine' && b.package === 'acme-core'),
      'expected engine blocker for acme-core@3.0.0',
    );
  });

  it('returns unknown for missing packages or unresolvable versions', async () => {
    const missingPkg = await checkUpgradeCompat(
      { package: 'nonexistent-pkg', targetVersion: '1.0.0', cwd: sampleApp },
      { fixtureRegistryDir: fixtureRegistry, nodeVersion: '22.13.0' },
    );
    assert.equal(missingPkg.status, 'unknown');
    assert.equal(missingPkg.blockers[0]?.kind, 'missing_package');

    const missingVer = await checkUpgradeCompat(
      { package: 'acme-core', targetVersion: '99.0.0', cwd: sampleApp },
      { fixtureRegistryDir: fixtureRegistry, nodeVersion: '22.13.0' },
    );
    assert.equal(missingVer.status, 'unknown');
    assert.equal(missingVer.blockers[0]?.kind, 'unknown_version');
  });

  it('is strictly read-only and never modifies files inside cwd', async () => {
    const before = await snapshotDir(sampleApp);
    await checkUpgradeCompat(
      { package: 'acme-core', targetVersion: '2.0.0', cwd: sampleApp },
      { fixtureRegistryDir: fixtureRegistry, nodeVersion: '22.13.0' },
    );
    const after = await snapshotDir(sampleApp);

    assert.deepEqual([...after.keys()], [...before.keys()]);
    for (const [file, prev] of before) {
      const next = after.get(file);
      assert.ok(next);
      assert.equal(next.content, prev.content, `content mutated for ${file}`);
      assert.equal(next.mtimeMs, prev.mtimeMs, `mtime mutated for ${file}`);
    }
  });
});
