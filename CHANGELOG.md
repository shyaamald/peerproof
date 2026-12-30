# Changelog

All notable changes to `peerproof` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-30

### Added
- Automatic `@types/<pkg>` fallback in `diff_used_api` when a package version ships no `.d.ts` files (including ambient `declare namespace` and `export =` support for DefinitelyTyped packages such as `@types/react`).
- Missing-lockfile warning in `check_upgrade_compat` (`warnings`) and `minimal_bump_plan` (`notes`) when `package-lock.json` is absent (also flagging detected `pnpm-lock.yaml` or `yarn.lock`).
- Clearer CLI output for `Warnings:` in `check` reports.

### Changed
- `minimal_bump_plan` notes now say `Install <pkg>@<ver> (missing required peer dependency).` for newly added required peers instead of `Bump <pkg> from none to <ver>`.
- Added a Windows CLI tip in `README.md` regarding quoting caret ranges (`"^3.24.0"`) and using `npx.cmd`.

## [0.1.1] - 2026-12-30

### Fixed
- Avoid unnecessary registry packument requests in `check_upgrade_compat` and `minimal_bump_plan` on `package-lock.json` v2/v3 projects where omitted `peerDependencies` already means none (dramatically speeding up large repos such as `nestjs/nest` with 900+ top-level lockfile entries).
- Limit fallback sibling hydration (lockfile v1 / no lockfile) to direct dependencies.
- Normalized `"bin": { "peerproof": "dist/bin.js" }` in `package.json` to silence the npm publish auto-cleanup warning.

## [0.1.0] - 2026-12-30

### Added
- Strictly read-only core library (`@peerproof/core`) implementing:
  - `check_upgrade_compat`: bidirectional `peerDependencies`, `engines.node`, root `peerDependencies`, `overrides`, and direct sibling constraint checks.
  - `diff_used_api`: TypeScript AST usage scanner (ESM, subpath, namespace, re-export, `require()`, dynamic `import()`), in-memory `.d.ts` + `package.json` `exports` (including wildcard `"./*"`) extractor, and structural breaking-change differ.
  - `minimal_bump_plan`: deterministic bounded best-first search for minimal coordinated companion bumps.
- ETag (`If-None-Match` / `304`) + TTL registry cache stored outside target `cwd`, with timeout protection and corrupted-cache recovery.
- CLI wrapper (`npx peerproof check|diff|plan`) with human-readable and `--json` output.
- Read-only `stdio` MCP server (`npx peerproof --mcp`) exposing all three tools with `readOnlyHint: true`.
- Offline fixtures (`fixtures/`) and unit/integration test suites covering core, CLI, MCP stdio framing, edge cases, and the bundled `dist/bin.js` artifact.
- Single-package publish bundle (`dist/bin.js`, `dist/index.js`) via `esbuild`, MIT license, and GitHub Actions CI/release workflows.
