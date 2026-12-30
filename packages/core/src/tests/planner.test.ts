import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { minimalBumpPlan } from '../index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..', '..', '..');
const sampleApp = join(repoRoot, 'fixtures', 'sample-app');
const infeasibleApp = join(repoRoot, 'fixtures', 'infeasible-app');
const fixtureRegistry = join(repoRoot, 'fixtures', 'registry');

describe('minimalBumpPlan', () => {
  it('computes minimal coordinated companion bumps for acme-core@2.0.0', async () => {
    const res = await minimalBumpPlan(
      { package: 'acme-core', targetVersion: '2.0.0', cwd: sampleApp },
      { fixtureRegistryDir: fixtureRegistry, nodeVersion: '22.13.0' },
    );

    assert.equal(res.feasible, true);
    assert.deepEqual(res.bumps, [
      { package: 'acme-core', from: '1.4.0', to: '2.0.0' },
      { package: 'acme-react', from: '1.2.0', to: '2.0.0' },
      { package: 'acme-theme', from: '1.0.0', to: '2.0.0' },
    ]);
    assert.ok(res.notes.length > 0);
  });

  it('requires no companion bumps for an already-compatible minor upgrade', async () => {
    const res = await minimalBumpPlan(
      { package: 'acme-core', targetVersion: '1.5.0', cwd: sampleApp },
      { fixtureRegistryDir: fixtureRegistry, nodeVersion: '22.13.0' },
    );

    assert.equal(res.feasible, true);
    assert.deepEqual(res.bumps, [{ package: 'acme-core', from: '1.4.0', to: '1.5.0' }]);
  });

  it('returns infeasible when a sibling has no compatible version', async () => {
    const res = await minimalBumpPlan(
      { package: 'acme-core', targetVersion: '2.0.0', cwd: infeasibleApp },
      { fixtureRegistryDir: fixtureRegistry, nodeVersion: '22.13.0' },
    );

    assert.equal(res.feasible, false);
    assert.deepEqual(res.bumps, []);
    assert.ok(
      res.notes.some((n) => n.includes('acme-legacy')),
      `Expected notes to mention acme-legacy, got: ${res.notes.join('; ')}`,
    );
  });

  it('returns infeasible when the target violates engines.node', async () => {
    const res = await minimalBumpPlan(
      { package: 'acme-core', targetVersion: '3.0.0', cwd: sampleApp },
      { fixtureRegistryDir: fixtureRegistry, nodeVersion: '22.13.0' },
    );

    assert.equal(res.feasible, false);
    assert.deepEqual(res.bumps, []);
    assert.ok(
      res.notes.some((n) => n.includes('engines.node')),
      `Expected notes to mention engines.node, got: ${res.notes.join('; ')}`,
    );
  });
});
