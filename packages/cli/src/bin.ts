#!/usr/bin/env node
import { parseCliArgs } from './args.js';
import { runCli } from './index.js';

const argv = process.argv.slice(2);
const isMcp = parseCliArgs(argv).command === 'mcp';

runCli(argv).then(
  (code) => {
    if (!isMcp) {
      process.exitCode = code;
    }
  },
  (err: unknown) => {
    const message = err instanceof Error ? err.stack ?? err.message : String(err);
    process.stderr.write(`[peerproof] fatal: ${message}\n`);
    process.exitCode = 1;
  },
);
