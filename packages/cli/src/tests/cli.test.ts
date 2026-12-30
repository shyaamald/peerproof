import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parsePackageSpec, runCli } from '../index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..', '..', '..');
const sampleApp = join(repoRoot, 'fixtures', 'sample-app');
const fixtureRegistry = join(repoRoot, 'fixtures', 'registry');

async function invoke(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
  });
  return { code, stdout, stderr };
}

describe('peerproof CLI', () => {
  it('parses scoped package specs accurately', () => {
    assert.deepEqual(parsePackageSpec('@acme/core@2.0.0'), {
      packageName: '@acme/core',
      version: '2.0.0',
    });
    assert.deepEqual(parsePackageSpec('@acme/core'), {
      packageName: '@acme/core',
    });
    assert.deepEqual(parsePackageSpec('lodash@^4.17.21'), {
      packageName: 'lodash',
      version: '^4.17.21',
    });
  });

  it('runs check, diff, and plan in --json mode with exact schemas', async () => {
    const check = await invoke([
      'check',
      'acme-core@2.0.0',
      '--cwd',
      sampleApp,
      '--fixtures',
      fixtureRegistry,
      '--node-version',
      '22.13.0',
      '--json',
    ]);
    assert.equal(check.code, 0);
    assert.equal(check.stderr, '');
    const checkJson = JSON.parse(check.stdout);
    assert.equal(checkJson.status, 'conflict');
    assert.ok(Array.isArray(checkJson.blockers));
    assert.ok(Array.isArray(checkJson.peerConflicts));

    const diff = await invoke([
      'diff',
      'acme-core',
      '1.4.0',
      '2.0.0',
      '--cwd',
      sampleApp,
      '--fixtures',
      fixtureRegistry,
      '--json',
    ]);
    assert.equal(diff.code, 0);
    const diffJson = JSON.parse(diff.stdout);
    assert.ok(Array.isArray(diffJson.usedSymbols));
    assert.ok(diffJson.breakingHits.length >= 5);

    const plan = await invoke([
      'plan',
      'acme-core@2.0.0',
      '--cwd',
      sampleApp,
      '--fixtures',
      fixtureRegistry,
      '--node-version',
      '22.13.0',
      '--json',
    ]);
    assert.equal(plan.code, 0);
    const planJson = JSON.parse(plan.stdout);
    assert.equal(planJson.feasible, true);
    assert.equal(planJson.bumps.length, 3);
  });

  it('runs check, diff, and plan in human-readable mode', async () => {
    const check = await invoke([
      'check',
      'acme-core@2.0.0',
      '--cwd',
      sampleApp,
      '--fixtures',
      fixtureRegistry,
      '--node-version',
      '22.13.0',
    ]);
    assert.equal(check.code, 0);
    assert.ok(check.stdout.includes('CONFLICT'));
    assert.ok(check.stdout.includes('Peer conflicts:'));

    const diff = await invoke([
      'diff',
      'acme-core',
      '1.4.0',
      '2.0.0',
      '--cwd',
      sampleApp,
      '--fixtures',
      fixtureRegistry,
    ]);
    assert.equal(diff.code, 0);
    assert.ok(diff.stdout.includes('Breaking hits:'));

    const plan = await invoke([
      'plan',
      'acme-core@2.0.0',
      '--cwd',
      sampleApp,
      '--fixtures',
      fixtureRegistry,
      '--node-version',
      '22.13.0',
    ]);
    assert.equal(plan.code, 0);
    assert.ok(plan.stdout.includes('FEASIBLE'));
    assert.ok(plan.stdout.includes('acme-react: 1.2.0 -> 2.0.0'));
  });
});
