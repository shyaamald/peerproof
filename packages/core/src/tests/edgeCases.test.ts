import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkUpgradeCompat,
  createTarGz,
  diffUsedApi,
  FixtureRegistryClient,
  minimalBumpPlan,
  NpmRegistryClient,
  type Packument,
  type RegistryClient,
} from '../index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..', '..', '..');
const sampleApp = join(repoRoot, 'fixtures', 'sample-app');
const fixtureRegistry = join(repoRoot, 'fixtures', 'registry');
const bundledBin = join(repoRoot, 'dist', 'bin.js');

describe('edge cases and bundled entrypoint', () => {
  it('recovers cleanly from a corrupted packument cache file', async () => {
    let requestCount = 0;
    const server = createServer((_req, res) => {
      requestCount++;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          name: 'demo-pkg',
          'dist-tags': { latest: '1.2.3' },
          versions: { '1.2.3': { name: 'demo-pkg', version: '1.2.3' } },
        }),
      );
    });

    await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const registryUrl = `http://127.0.0.1:${addr.port}`;
    const cacheDir = await mkdtemp(join(tmpdir(), 'peerproof-corrupt-cache-'));

    try {
      const url = `${registryUrl}/demo-pkg`;
      const key = createHash('sha256').update(`packument:${url}`).digest('hex');
      await writeFile(
        join(cacheDir, `${key}.meta.json`),
        JSON.stringify({ etag: '"bad"', fetchedAt: Date.now(), url }),
        'utf8',
      );
      await writeFile(join(cacheDir, `${key}.body.json`), '{ not valid json', 'utf8');

      const client = new NpmRegistryClient({ registryUrl, cacheDir, cacheTtlMs: 60_000 });
      const packument = await client.getPackument('demo-pkg');
      assert.equal(packument?.['dist-tags']?.latest, '1.2.3');
      assert.equal(requestCount, 1);
    } finally {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('supports package.json exports wildcards when diffing subpaths', async () => {
    const v1Tgz = createTarGz({
      'package.json': JSON.stringify({
        name: 'acme-core',
        version: '1.0.0',
        exports: {
          '.': './dist/index.js',
          './*': './dist/*.js',
        },
      }),
      'dist/index.d.ts': 'export declare function createClient(): void;',
      'dist/http.d.ts':
        'export declare function fetchRaw(url: string): Promise<string>;\nexport declare function fetchJson<T>(url: string): Promise<T>;',
    });

    const v2Tgz = createTarGz({
      'package.json': JSON.stringify({
        name: 'acme-core',
        version: '2.0.0',
        exports: {
          '.': './dist/index.js',
          './*': './dist/*.js',
        },
      }),
      'dist/index.d.ts': 'export declare function createClient(): void;',
      'dist/http.d.ts': 'export declare function fetchJson<T>(url: string): Promise<T>;',
    });

    const registry: RegistryClient = {
      async getPackument(pkgName: string): Promise<Packument | null> {
        if (pkgName !== 'acme-core') return null;
        return { name: 'acme-core', versions: { '1.0.0': {}, '2.0.0': {} } };
      },
      async getTarball(pkgName: string, version: string): Promise<Uint8Array | null> {
        if (pkgName !== 'acme-core') return null;
        return version === '1.0.0' ? v1Tgz : version === '2.0.0' ? v2Tgz : null;
      },
    };

    const res = await diffUsedApi(
      { package: 'acme-core', fromVersion: '1.0.0', toVersion: '2.0.0', cwd: sampleApp },
      { registry },
    );

    assert.ok(
      res.breakingHits.some((h) => h.symbol === './http#fetchRaw' && h.change === 'removed'),
      'expected wildcard ./http subpath to resolve and flag removed fetchRaw',
    );
  });

  it('emits a warning when a package version ships no .d.ts files', async () => {
    const noTypesTgz = createTarGz({
      'package.json': JSON.stringify({ name: 'acme-core', version: '1.0.0', main: './index.js' }),
      'index.js': 'module.exports = {};',
    });

    const registry: RegistryClient = {
      async getPackument(pkgName: string): Promise<Packument | null> {
        if (pkgName !== 'acme-core') return null;
        return { name: 'acme-core', versions: { '1.0.0': {}, '2.0.0': {} } };
      },
      async getTarball(): Promise<Uint8Array | null> {
        return noTypesTgz;
      },
    };

    const res = await diffUsedApi(
      { package: 'acme-core', fromVersion: '1.0.0', toVersion: '2.0.0', cwd: sampleApp },
      { registry },
    );

    assert.ok(res.warnings && res.warnings.length >= 2);
    assert.ok(res.warnings.some((w) => w.includes('no .d.ts')));
  });

  it('runs the bundled dist/bin.js cleanly in both CLI --json and --mcp stdio modes', async () => {
    // 1. CLI --json mode
    const cliOutput = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolvePromise, reject) => {
        const child = spawn(
          process.execPath,
          [
            bundledBin,
            'check',
            'acme-core@2.0.0',
            '--cwd',
            sampleApp,
            '--fixtures',
            fixtureRegistry,
            '--node-version',
            '22.13.0',
            '--json',
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (d: string) => {
          stdout += d;
        });
        child.stderr.on('data', (d: string) => {
          stderr += d;
        });
        child.on('error', reject);
        child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
      },
    );

    assert.equal(cliOutput.code, 0, cliOutput.stderr);
    assert.equal(cliOutput.stderr, '');
    const parsedCli = JSON.parse(cliOutput.stdout);
    assert.equal(parsedCli.status, 'conflict');

    // 2. MCP stdio mode
    const mcpLines = await new Promise<string[]>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [bundledBin, '--mcp', '--node-version', '22.13.0'], {
        env: { ...process.env, PEERPROOF_FIXTURE_REGISTRY: fixtureRegistry },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const lines: string[] = [];
      let buf = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('Timed out waiting for bundled MCP server response'));
      }, 10_000);

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          lines.push(line);
          const msg = JSON.parse(line) as { id?: number };
          if (msg.id === 1) {
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
          } else if (msg.id === 2) {
            clearTimeout(timer);
            child.stdin.end();
            child.kill();
            resolvePromise(lines);
          }
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'bundle-smoke', version: '0.1.0' },
          },
        }) + '\n',
      );
    });

    assert.equal(mcpLines.length, 2);
    const listResp = JSON.parse(mcpLines[1]) as {
      result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> };
    };
    assert.deepEqual(
      listResp.result.tools.map((t) => t.name).sort(),
      ['check_upgrade_compat', 'diff_used_api', 'minimal_bump_plan'],
    );
  });

  it('does not fetch sibling packuments when lockfile v3 omits peerDependencies', async () => {
    const fixtureClient = new FixtureRegistryClient(fixtureRegistry);
    const fetchedPackages: string[] = [];
    const countingRegistry: RegistryClient = {
      async getPackument(pkgName: string): Promise<Packument | null> {
        fetchedPackages.push(pkgName);
        return fixtureClient.getPackument(pkgName);
      },
      getTarball: (pkgName, version) => fixtureClient.getTarball(pkgName, version),
    };

    const compatRes = await checkUpgradeCompat(
      { package: 'acme-core', targetVersion: '1.5.0', cwd: sampleApp },
      { registry: countingRegistry, nodeVersion: '22.13.0' },
    );
    assert.equal(compatRes.status, 'compatible');
    assert.deepEqual(fetchedPackages, ['acme-core']);

    fetchedPackages.length = 0;
    const planRes = await minimalBumpPlan(
      { package: 'acme-core', targetVersion: '1.5.0', cwd: sampleApp },
      { registry: countingRegistry, nodeVersion: '22.13.0' },
    );
    assert.equal(planRes.feasible, true);
    assert.deepEqual(fetchedPackages, ['acme-core']);
  });

  it('falls back to @types/<pkg> and handles ambient declare namespace with export =', async () => {
    const jsOnlyTgz = createTarGz({
      'package.json': JSON.stringify({ name: 'acme-core', version: '1.0.0', main: './index.js' }),
      'index.js': 'module.exports = {};',
    });
    const typesV1 = createTarGz({
      'package.json': JSON.stringify({ name: '@types/acme-core', version: '1.0.4', types: 'index.d.ts' }),
      'index.d.ts': `export = Acme;
declare namespace Acme {
  function legacyConnect(host: string): void;
  function createClient(url: string): void;
}`,
    });
    const typesV2 = createTarGz({
      'package.json': JSON.stringify({ name: '@types/acme-core', version: '2.0.1', types: 'index.d.ts' }),
      'index.d.ts': `export = Acme;
declare namespace Acme {
  function createClient(url: string, apiKey: string): void;
}`,
    });

    const registry: RegistryClient = {
      async getPackument(pkgName: string): Promise<Packument | null> {
        if (pkgName === 'acme-core') {
          return { name: 'acme-core', versions: { '1.0.0': {}, '2.0.0': {} } };
        }
        if (pkgName === '@types/acme-core') {
          return { name: '@types/acme-core', versions: { '1.0.4': {}, '2.0.1': {} } };
        }
        return null;
      },
      async getTarball(pkgName: string, version: string): Promise<Uint8Array | null> {
        if (pkgName === 'acme-core') return jsOnlyTgz;
        if (pkgName === '@types/acme-core' && version === '1.0.4') return typesV1;
        if (pkgName === '@types/acme-core' && version === '2.0.1') return typesV2;
        return null;
      },
    };

    const res = await diffUsedApi(
      { package: 'acme-core', fromVersion: '1.0.0', toVersion: '2.0.0', cwd: sampleApp },
      { registry },
    );

    assert.ok(res.breakingHits.some((h) => h.symbol === 'legacyConnect' && h.change === 'removed'));
    assert.ok(res.breakingHits.some((h) => h.symbol === 'createClient' && h.change === 'signature'));
    assert.ok(res.warnings?.some((w) => w.includes('Using @types/acme-core@1.0.4')));
    assert.ok(res.warnings?.some((w) => w.includes('Using @types/acme-core@2.0.1')));
  });

  it('warns when package-lock.json is missing and detects pnpm-lock.yaml', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'peerproof-nolock-'));
    try {
      await writeFile(
        join(tempDir, 'package.json'),
        JSON.stringify({ name: 'pnpm-app', version: '1.0.0', dependencies: { 'demo-lib': '^1.0.0' } }),
        'utf8',
      );
      await writeFile(join(tempDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');

      const registry: RegistryClient = {
        async getPackument(pkgName: string): Promise<Packument | null> {
          if (pkgName !== 'demo-lib') return null;
          return { name: 'demo-lib', versions: { '1.0.0': {}, '2.0.0': {} } };
        },
        async getTarball(): Promise<Uint8Array | null> {
          return null;
        },
      };

      const checkRes = await checkUpgradeCompat(
        { package: 'demo-lib', targetVersion: '2.0.0', cwd: tempDir },
        { registry, nodeVersion: '22.13.0' },
      );
      assert.equal(checkRes.status, 'compatible');
      assert.ok(checkRes.warnings?.some((w) => w.includes('No package-lock.json found') && w.includes('pnpm-lock.yaml')));

      const planRes = await minimalBumpPlan(
        { package: 'demo-lib', targetVersion: '2.0.0', cwd: tempDir },
        { registry, nodeVersion: '22.13.0' },
      );
      assert.equal(planRes.feasible, true);
      assert.ok(planRes.notes.some((n) => n.includes('No package-lock.json found') && n.includes('pnpm-lock.yaml')));
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('uses Install wording for newly added required peer dependencies', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'peerproof-newpeer-'));
    try {
      await writeFile(
        join(tempDir, 'package.json'),
        JSON.stringify({ name: 'newpeer-app', version: '1.0.0', dependencies: { 'pkg-a': '1.0.0' } }),
        'utf8',
      );
      await writeFile(
        join(tempDir, 'package-lock.json'),
        JSON.stringify({
          name: 'newpeer-app',
          version: '1.0.0',
          lockfileVersion: 3,
          packages: {
            '': { name: 'newpeer-app', version: '1.0.0' },
            'node_modules/pkg-a': { version: '1.0.0' },
          },
        }),
        'utf8',
      );

      const registry: RegistryClient = {
        async getPackument(pkgName: string): Promise<Packument | null> {
          if (pkgName === 'pkg-a') {
            return {
              name: 'pkg-a',
              versions: {
                '1.0.0': {},
                '2.0.0': { peerDependencies: { 'new-peer': '^1.0.0' } },
              },
            };
          }
          if (pkgName === 'new-peer') {
            return { name: 'new-peer', versions: { '1.0.0': {}, '1.1.0': {} } };
          }
          return null;
        },
        async getTarball(): Promise<Uint8Array | null> {
          return null;
        },
      };

      const planRes = await minimalBumpPlan(
        { package: 'pkg-a', targetVersion: '2.0.0', cwd: tempDir },
        { registry, nodeVersion: '22.13.0' },
      );
      assert.equal(planRes.feasible, true);
      assert.deepEqual(planRes.bumps, [
        { package: 'pkg-a', from: '1.0.0', to: '2.0.0' },
        { package: 'new-peer', from: 'none', to: '1.0.0' },
      ]);
      assert.ok(planRes.notes.includes('Install new-peer@1.0.0 (missing required peer dependency).'));
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
