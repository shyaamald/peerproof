#!/usr/bin/env node
import { startMcpServer } from './server.js';

startMcpServer().catch((err: unknown) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`[peerproof-mcp] fatal: ${message}\n`);
  process.exitCode = 1;
});
