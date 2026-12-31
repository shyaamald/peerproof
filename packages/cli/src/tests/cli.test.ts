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
    assert.ok(check.stdout.includes('needs acme-theme ^2.0.0'));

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
    assert.ok(diff.stdout.includes('BREAKING HITS'));
    assert.ok(diff.stdout.includes('8 imports checked'));
    assert.ok(diff.stdout.includes('L2'));
    assert.ok(diff.stdout.includes('requires new argument'));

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
    assert.ok(plan.stdout.includes('UPGRADE PLAN'));
    assert.ok(plan.stdout.includes('acme-react'));
    assert.ok(plan.stdout.includes('1.2.0 → 2.0.0'));
  });

  it('runs unified report shorthand (`peerproof <pkg>@<ver>`) in human and --json modes', async () => {
    const human = await invoke([
      'acme-core@2.0.0',
      '--cwd',
      sampleApp,
      '--fixtures',
      fixtureRegistry,
      '--node-version',
      '22.13.0',
    ]);
    assert.equal(human.code, 0);
    assert.equal(human.stderr, '');
    assert.ok(human.stdout.includes('┌  peerproof · acme-core 1.4.0 → 2.0.0'));
    assert.ok(human.stdout.includes('PEER CONFLICTS (3)'));
    assert.ok(human.stdout.includes('BREAKING HITS (6 hits across 3 files · 8 imports checked)'));
    assert.ok(human.stdout.includes('L2'));
    assert.ok(human.stdout.includes('requires new argument'));
    assert.ok(human.stdout.includes("requires new field 'apiKey'"));
    assert.ok(human.stdout.includes('(from acme-core/http)'));
    assert.ok(human.stdout.includes('UPGRADE PLAN (3 packages to bump together)'));
    assert.ok(human.stdout.includes('Verdict: 3 conflicts (fixable) · 6 breaking hits in your code'));

    const json = await invoke([
      'audit',
      'acme-core@2.0.0',
      '--cwd',
      sampleApp,
      '--fixtures',
      fixtureRegistry,
      '--node-version',
      '22.13.0',
      '--json',
    ]);
    assert.equal(json.code, 0);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.compat.status, 'conflict');
    assert.equal(parsed.diff.breakingHits.length, 6);
    assert.equal(parsed.plan.feasible, true);
    assert.equal(parsed.plan.bumps.length, 3);
  });
});
