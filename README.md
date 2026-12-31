# peerproof

[![CI](https://github.com/shyaamald/peerproof/actions/workflows/ci.yml/badge.svg)](https://github.com/shyaamald/peerproof/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/peerproof.svg)](https://www.npmjs.com/package/peerproof)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

`peerproof` is a strictly read-only, deterministic npm/TypeScript upgrade-compatibility and breaking-API diff tool. It ships one core library and two thin wrappers: a CLI (`npx peerproof`) and a `stdio` MCP server (`npx peerproof --mcp`).

There are **zero LLM calls** inside `peerproof`. It never edits `package.json`, lockfiles, or source files, and never runs `npm install` or package lifecycle scripts.

## Architecture

```text
peerproof
├── packages
│   ├── core        # manifest/lockfile parser, ETag+TTL registry client, AST import scanner, .d.ts diff, planner
│   ├── cli         # `npx peerproof` entrypoint with human-readable and --json output
│   └── mcp         # `npx peerproof --mcp` read-only stdio MCP server wrapping core
├── scripts
│   └── bundle.mjs  # bundles the single published `peerproof` package into dist/bin.js & dist/index.js
└── fixtures        # sample TS repos + mocked npm packuments & .tgz tarballs for offline tests/demos
```

## The 3 Read-Only Tools

Both the CLI and MCP server expose the same three operations:

1. **`check_upgrade_compat`**
   - Input: `{ package: string, targetVersion: string, cwd: string }`
   - Output: `{ status: 'compatible' | 'conflict' | 'unknown', package, currentVersion, targetVersion, resolvedTargetVersion, blockers: [...], peerConflicts: [...] }`
   - Checks `peerDependencies` (both directions: target requiring local siblings, and local siblings requiring target), `engines.node`, root `peerDependencies`, `overrides`, and direct sibling dependency constraints.

2. **`diff_used_api`**
   - Input: `{ package: string, fromVersion: string, toVersion: string, cwd: string }`
   - Output: `{ package, fromVersion, toVersion, usedSymbols: string[], breakingHits: [{ symbol, file, line, change: 'removed' | 'signature', detail?, subpath? }] }`
   - Scans `cwd` (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`) for ESM imports, namespace accesses, subpath imports, re-exports, `require()`, and dynamic `import()`. Compares `.d.ts` + `package.json` `exports` (including wildcard `"./*"` patterns) strictly in memory, automatically falling back to matching `@types/<pkg>` declarations when a package ships no `.d.ts` files, and reports only breaking changes touching symbols the repo actually uses.

3. **`minimal_bump_plan`**
   - Input: `{ package: string, targetVersion: string, cwd: string }`
   - Output: `{ feasible: boolean, bumps: [{ package, from, to }], notes: string[] }`
   - Runs a bounded, deterministic best-first search over published versions to compute the smallest coordinated set of companion bumps satisfying local peer and manifest constraints.

## CLI Usage

```bash
# Run all 3 checks together (peer conflicts + breaking hits + upgrade plan)
npx -y peerproof acme-core@2.0.0 --cwd fixtures/sample-app --fixtures fixtures/registry

# Or run each operation individually
npx -y peerproof check acme-core@2.0.0 --cwd fixtures/sample-app --fixtures fixtures/registry
npx -y peerproof diff acme-core 1.4.0 2.0.0 --cwd fixtures/sample-app --fixtures fixtures/registry
npx -y peerproof plan acme-core@2.0.0 --cwd fixtures/sample-app --fixtures fixtures/registry

# Add --json to any command for structured output
npx -y peerproof acme-core@2.0.0 --cwd fixtures/sample-app --fixtures fixtures/registry --json
```

Omitting `--fixtures` fetches metadata from `https://registry.npmjs.org` with ETag (`If-None-Match` / `304`) + TTL disk caching stored outside the target `cwd` (defaults to `<os.tmpdir()>/peerproof-cache`, overridable via `--cache-dir` or `PEERPROOF_CACHE_DIR`).

> **Windows tip:** Quote caret ranges like `"zod@^3.24.0"` in `cmd.exe` / PowerShell (since `^` is the escape character in `cmd.exe`), and use `npx.cmd` if PowerShell execution policy blocks `npx.ps1`.

### Sample Output (`npm run demo:offline`)

```text
┌  peerproof · acme-core 1.4.0 → 2.0.0
│
├─ ✗ PEER CONFLICTS (3)
│    acme-core@2.0.0   needs acme-theme ^2.0.0  (you have 1.0.0)
│    acme-react@1.2.0  needs acme-core ^1.0.0   (target is 2.0.0)
│    acme-theme@1.0.0  needs acme-core ^1.0.0   (target is 2.0.0)
│
├─ ✗ BREAKING HITS (6 hits across 3 files · 8 imports checked)
│    src/cjs-usage.ts
│      L1  oldHelper      removed in 2.0.0
│    src/client.ts
│      L1  fetchRaw       removed in 2.0.0 (from acme-core/http)
│      L5  legacyConnect  removed in 2.0.0
│    src/index.ts
│      L2  createClient   requires new argument
│      L3  legacyConnect  removed in 2.0.0
│      L6  ClientOptions  requires new field 'apiKey'
│
├─ ✓ UPGRADE PLAN (3 packages to bump together)
│    acme-core   1.4.0 → 2.0.0
│    acme-react  1.2.0 → 2.0.0
│    acme-theme  1.0.0 → 2.0.0
│
└  Verdict: 3 conflicts (fixable) · 6 breaking hits in your code
```

## MCP Server Configuration

All three tools are registered with `readOnlyHint: true`, `destructiveHint: false`, and `idempotentHint: true`. Only JSON-RPC frames are written to `stdout`; diagnostics go to `stderr`.

### Claude Desktop / Cursor / Antigravity

```json
{
  "mcpServers": {
    "peerproof": {
      "command": "npx",
      "args": ["-y", "peerproof", "--mcp"]
    }
  }
}
```

### VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "peerproof": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "peerproof", "--mcp"]
    }
  }
}
```

### Offline Demo Mode

```json
{
  "mcpServers": {
    "peerproof": {
      "command": "node",
      "args": ["dist/bin.js", "--mcp"],
      "env": {
        "PEERPROOF_FIXTURE_REGISTRY": "./fixtures/registry"
      }
    }
  }
}
```

## Local Development & Tests

```bash
npm install
npm run typecheck
npm test
npm run demo:offline
npm pack --dry-run
```

All unit/integration tests (`core`, `cli`, `mcp`, edge cases, and bundled `dist/bin.js` smoke tests) and the offline demo run with zero live network calls.

## Explicitly Out of Scope (v1)

- Multi-language support (Python/`uv`, `.NET`/NuGet)
- Monorepo/workspace-wide SAT solving
- Changelog NLP / LLM summarization
- Automated PR creation or auto-editing lockfiles

## Contributing & Security

- See [CONTRIBUTING.md](./CONTRIBUTING.md) for development guidelines.
- See [SECURITY.md](./SECURITY.md) for our read-only security model and vulnerability reporting.

## License

[MIT](./LICENSE) © 2026 [shyaamald](https://github.com/shyaamald)
