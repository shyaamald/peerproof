import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  checkUpgradeCompat,
  diffUsedApi,
  minimalBumpPlan,
  type PeerproofOptions,
} from '@peerproof/core';
import { z } from 'zod';

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

function toErrorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[peerproof-mcp] error: ${message}\n`);
  return {
    isError: true as const,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ error: message }, null, 2),
      },
    ],
  };
}

export function createPeerproofMcpServer(options: PeerproofOptions = {}): McpServer {
  const server = new McpServer({
    name: 'peerproof',
    version: '0.1.0',
  });

  server.registerTool(
    'check_upgrade_compat',
    {
      title: 'Check Upgrade Compatibility',
      description:
        'Read-only check whether package@targetVersion satisfies local peerDependencies, engines, and sibling version constraints in cwd.',
      inputSchema: {
        package: z.string().min(1).describe('npm package name (e.g. "acme-core" or "@scope/pkg")'),
        targetVersion: z
          .string()
          .min(1)
          .describe('Target version, dist-tag, or semver range (e.g. "2.0.0" or "latest")'),
        cwd: z.string().min(1).describe('Path to the target project directory'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        const result = await checkUpgradeCompat(args, options);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );

  server.registerTool(
    'diff_used_api',
    {
      title: 'Diff Used Public API',
      description:
        'Read-only scan of cwd for actual imports/usages of package, comparing exported .d.ts and package exports between fromVersion and toVersion to report only breaking changes affecting used symbols.',
      inputSchema: {
        package: z.string().min(1).describe('npm package name'),
        fromVersion: z.string().min(1).describe('Current/baseline version'),
        toVersion: z.string().min(1).describe('Target version to compare against'),
        cwd: z.string().min(1).describe('Path to the target project directory'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        const result = await diffUsedApi(args, options);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );

  server.registerTool(
    'minimal_bump_plan',
    {
      title: 'Minimal Bump Plan',
      description:
        'Read-only planner that computes the smallest coordinated set of companion package bumps needed so package@targetVersion satisfies local peer and manifest constraints.',
      inputSchema: {
        package: z.string().min(1).describe('npm package name'),
        targetVersion: z.string().min(1).describe('Target version, dist-tag, or semver range'),
        cwd: z.string().min(1).describe('Path to the target project directory'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        const result = await minimalBumpPlan(args, options);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );

  return server;
}

/**
 * Starts the read-only stdio MCP server.
 * Never writes anything to stdout except MCP JSON-RPC frames managed by StdioServerTransport.
 */
export async function startMcpServer(options: PeerproofOptions = {}): Promise<void> {
  const server = createPeerproofMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
