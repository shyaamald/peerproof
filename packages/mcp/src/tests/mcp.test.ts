import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..', '..', '..');
const cliBin = join(repoRoot, 'packages', 'cli', 'dist', 'bin.js');
const sampleApp = join(repoRoot, 'fixtures', 'sample-app');
const fixtureRegistry = join(repoRoot, 'fixtures', 'registry');

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number;
  result?: unknown;
  error?: unknown;
}

describe('peerproof stdio MCP server', () => {
  it('exposes the 3 read-only tools over clean JSON-RPC stdio framing', async () => {
    const child = spawn(process.execPath, [cliBin, '--mcp', '--node-version', '22.13.0'], {
      env: {
        ...process.env,
        PEERPROOF_FIXTURE_REGISTRY: fixtureRegistry,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutLines: string[] = [];
    let stderrText = '';
    let buffer = '';
    const waiters = new Map<number, (msg: JsonRpcResponse) => void>();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stderr.on('data', (chunk: string) => {
      stderrText += chunk;
    });

    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        stdoutLines.push(line);
        const msg = JSON.parse(line) as JsonRpcResponse;
        if (typeof msg.id === 'number' && waiters.has(msg.id)) {
          const resolveFn = waiters.get(msg.id)!;
          waiters.delete(msg.id);
          resolveFn(msg);
        }
      }
    });

    function sendRequest(id: number, method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
      return new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(new Error(`Timeout waiting for MCP response id=${id} (${method}). stderr=${stderrText}`));
        }, 10_000);

        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolvePromise(msg);
        });

        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    }

    function sendNotification(method: string, params: Record<string, unknown> = {}): void {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    }

    try {
      const init = await sendRequest(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'peerproof-test', version: '0.1.0' },
      });
      assert.equal(init.error, undefined);
      sendNotification('notifications/initialized');

      const toolsList = (await sendRequest(2, 'tools/list')) as {
        result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> };
      };
      const names = toolsList.result.tools.map((t) => t.name).sort();
      assert.deepEqual(names, ['check_upgrade_compat', 'diff_used_api', 'minimal_bump_plan']);
      for (const tool of toolsList.result.tools) {
        assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} must be marked readOnlyHint: true`);
      }

      const compatCall = (await sendRequest(3, 'tools/call', {
        name: 'check_upgrade_compat',
        arguments: { package: 'acme-core', targetVersion: '2.0.0', cwd: sampleApp },
      })) as { result: { content: Array<{ type: string; text: string }> } };
      const compatData = JSON.parse(compatCall.result.content[0].text);
      assert.equal(compatData.status, 'conflict');

      const diffCall = (await sendRequest(4, 'tools/call', {
        name: 'diff_used_api',
        arguments: { package: 'acme-core', fromVersion: '1.4.0', toVersion: '2.0.0', cwd: sampleApp },
      })) as { result: { content: Array<{ type: string; text: string }> } };
      const diffData = JSON.parse(diffCall.result.content[0].text);
      assert.ok(diffData.breakingHits.some((h: { symbol: string }) => h.symbol === 'legacyConnect'));

      const planCall = (await sendRequest(5, 'tools/call', {
        name: 'minimal_bump_plan',
        arguments: { package: 'acme-core', targetVersion: '2.0.0', cwd: sampleApp },
      })) as { result: { content: Array<{ type: string; text: string }> } };
      const planData = JSON.parse(planCall.result.content[0].text);
      assert.equal(planData.feasible, true);
      assert.equal(planData.bumps.length, 3);

      // Every single stdout line must be valid JSON-RPC (no stray logs)
      assert.ok(stdoutLines.length >= 5);
      for (const line of stdoutLines) {
        const parsed = JSON.parse(line) as JsonRpcResponse;
        assert.equal(parsed.jsonrpc, '2.0');
      }
    } finally {
      child.stdin.end();
      child.kill();
    }
  });
});
