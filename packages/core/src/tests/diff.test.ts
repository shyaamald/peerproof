import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createTarGz,
  diffUsedApi,
  type Packument,
  type RegistryClient,
} from '../index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..', '..', '..');
const sampleApp = join(repoRoot, 'fixtures', 'sample-app');
const fixtureRegistry = join(repoRoot, 'fixtures', 'registry');

describe('diffUsedApi', () => {
  it('reports only breaking changes affecting actually used symbols', async () => {
    const res = await diffUsedApi(
      {
        package: 'acme-core',
        fromVersion: '1.4.0',
        toVersion: '2.0.0',
        cwd: sampleApp,
      },
      { fixtureRegistryDir: fixtureRegistry },
    );

    assert.equal(res.fromVersion, '1.4.0');
    assert.equal(res.toVersion, '2.0.0');

    // Every breaking hit uses POSIX forward slashes
    for (const hit of res.breakingHits) {
      assert.ok(!hit.file.includes('\\'), `Expected POSIX path, got: ${hit.file}`);
      assert.ok(hit.line >= 1, `Expected 1-indexed line number, got: ${hit.line}`);
    }

    const byKey = new Set(res.breakingHits.map((h) => `${h.file}:${h.symbol}:${h.change}`));
    assert.ok(byKey.has('src/index.ts:legacyConnect:removed'), 'legacyConnect removal in index.ts');
    assert.ok(byKey.has('src/client.ts:legacyConnect:removed'), 'namespace legacyConnect removal in client.ts');
    assert.ok(byKey.has('src/cjs-usage.ts:oldHelper:removed'), 'CJS oldHelper removal');
    assert.ok(byKey.has('src/index.ts:createClient:signature'), 'createClient signature change');
    assert.ok(byKey.has('src/index.ts:ClientOptions:signature'), 'ClientOptions required prop added');
    assert.ok(byKey.has('src/client.ts:./http#fetchRaw:removed'), 'subpath ./http fetchRaw removed');

    // Unused or non-breaking symbols must NOT appear
    const hitSymbols = new Set(res.breakingHits.map((h) => h.symbol));
    assert.ok(!hitSymbols.has('unusedRemovedFn'), 'unused symbol must not be flagged');
    assert.ok(!hitSymbols.has('formatToken'), 'optional param addition is non-breaking');
    assert.ok(!hitSymbols.has('ping'), 'param rename is non-breaking');
    assert.ok(!hitSymbols.has('./http#fetchJson'), 'optional param on generic fn is non-breaking');
  });

  it('detects removed package.json exports subpath', async () => {
    const v1Tgz = createTarGz({
      'package.json': JSON.stringify({
        name: 'acme-core',
        version: '1.0.0',
        exports: {
          '.': { types: './dist/index.d.ts' },
          './http': { types: './dist/http.d.ts' },
        },
      }),
      'dist/index.d.ts': 'export declare function createClient(): void;',
      'dist/http.d.ts': 'export declare function fetchRaw(url: string): Promise<string>;',
    });

    const v2Tgz = createTarGz({
      'package.json': JSON.stringify({
        name: 'acme-core',
        version: '2.0.0',
        exports: {
          '.': { types: './dist/index.d.ts' },
        },
      }),
      'dist/index.d.ts': 'export declare function createClient(): void;',
    });

    const memoryRegistry: RegistryClient = {
      async getPackument(pkgName: string): Promise<Packument | null> {
        if (pkgName !== 'acme-core') return null;
        return {
          name: 'acme-core',
          versions: { '1.0.0': {}, '2.0.0': {} },
        };
      },
      async getTarball(pkgName: string, version: string): Promise<Uint8Array | null> {
        if (pkgName !== 'acme-core') return null;
        if (version === '1.0.0') return v1Tgz;
        if (version === '2.0.0') return v2Tgz;
        return null;
      },
    };

    const res = await diffUsedApi(
      { package: 'acme-core', fromVersion: '1.0.0', toVersion: '2.0.0', cwd: sampleApp },
      { registry: memoryRegistry },
    );

    assert.ok(
      res.breakingHits.some(
        (h) => h.subpath === './http' && h.change === 'removed' && h.symbol === './http#fetchRaw',
      ),
      'expected removed subpath hit for ./http#fetchRaw',
    );
  });

  it('respects bounded output limits and sets truncated', async () => {
    const res = await diffUsedApi(
      {
        package: 'acme-core',
        fromVersion: '1.4.0',
        toVersion: '2.0.0',
        cwd: sampleApp,
      },
      {
        fixtureRegistryDir: fixtureRegistry,
        limits: { maxBreakingHits: 2, maxUsedSymbols: 3 },
      },
    );

    assert.equal(res.usedSymbols.length, 3);
    assert.equal(res.breakingHits.length, 2);
    assert.equal(res.truncated, true);
  });
});
