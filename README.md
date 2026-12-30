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
# Compatibility check
npx peerproof check acme-core@2.0.0 --cwd fixtures/sample-app --fixtures fixtures/registry

# Breaking-API diff scoped to actually used symbols
npx peerproof diff acme-core 1.4.0 2.0.0 --cwd fixtures/sample-app --fixtures fixtures/registry

# Minimal coordinated bump plan
npx peerproof plan acme-core@2.0.0 --cwd fixtures/sample-app --fixtures fixtures/registry

# Add --json to any command for structured output
npx peerproof check acme-core@2.0.0 --cwd fixtures/sample-app --fixtures fixtures/registry --json
```

Omitting `--fixtures` fetches metadata from `https://registry.npmjs.org` with ETag (`If-None-Match` / `304`) + TTL disk caching stored outside the target `cwd` (defaults to `<os.tmpdir()>/peerproof-cache`, overridable via `--cache-dir` or `PEERPROOF_CACHE_DIR`).

> **Windows tip:** Quote caret ranges like `"zod@^3.24.0"` in `cmd.exe` / PowerShell (since `^` is the escape character in `cmd.exe`), and use `npx.cmd` if PowerShell execution policy blocks `npx.ps1`.

### Sample Output (`npm run demo:offline`)

```text
Compatibility: CONFLICT (acme-core 1.4.0 -> 2.0.0)

Peer conflicts:
  - [target_requires_local] acme-core@2.0.0 requires peer acme-theme@'^2.0.0', but local version is 1.0.0
  - [local_requires_target] acme-react@1.2.0 requires peer acme-core@'^1.0.0', but target is 2.0.0
  - [local_requires_target] acme-theme@1.0.0 requires peer acme-core@'^1.0.0', but target is 2.0.0

Used API diff: acme-core 1.4.0 -> 2.0.0 (8 used symbol(s), 6 breaking hit(s))
Used symbols: ./http#fetchJson, ./http#fetchRaw, ClientOptions, createClient, formatToken, legacyConnect, oldHelper, ping

Breaking hits:
  - src/cjs-usage.ts:1 [removed] oldHelper — Export 'oldHelper' was removed in 2.0.0
  - src/client.ts:1 [removed] ./http#fetchRaw — Export 'fetchRaw' was removed in 2.0.0
  - src/client.ts:5 [removed] legacyConnect — Export 'legacyConnect' was removed in 2.0.0
  - src/index.ts:2 [signature] createClient — Signature changed from (string, ClientOptions?) => Promise<Client>
  - src/index.ts:3 [removed] legacyConnect — Export 'legacyConnect' was removed in 2.0.0
  - src/index.ts:6 [signature] ClientOptions — Added required member 'apiKey'

Minimal bump plan: FEASIBLE

Recommended bumps:
  - acme-core: 1.4.0 -> 2.0.0
  - acme-react: 1.2.0 -> 2.0.0
  - acme-theme: 1.0.0 -> 2.0.0

Notes:
  - Bump acme-react from 1.2.0 to 2.0.0 to satisfy peer/manifest constraints.
  - Bump acme-theme from 1.0.0 to 2.0.0 to satisfy peer/manifest constraints.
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
