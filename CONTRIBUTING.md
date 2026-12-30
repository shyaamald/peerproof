# Contributing to `peerproof`

Thanks for contributing! `peerproof` is designed around two core invariants:

1. **Strictly read-only**: Never mutate `package.json`, lockfiles, or source files in the target `cwd`. Never run `npm install` or package lifecycle scripts. Keep registry caches outside `cwd`.
2. **Deterministic & offline-testable**: Zero LLM calls inside the tool, and all unit/integration tests must pass offline using `fixtures/`.

## Local Development

```bash
npm install
npm run typecheck
npm test
npm run demo:offline
```

To inspect the exact npm publish payload before opening a PR affecting packaging:

```bash
npm pack --dry-run
```

## Repo Layout

- `packages/core` — manifest/lockfile parser, registry client, AST import scanner, `.d.ts` extractor/diff, bump planner.
- `packages/mcp` — read-only `stdio` MCP server wrapping `@peerproof/core` (diagnostics to `stderr` only).
- `packages/cli` — CLI wrapper and `--mcp` entrypoint.
- `scripts/bundle.mjs` — bundles the single published `peerproof` package into `dist/bin.js` and `dist/index.js`.
- `fixtures/` — sample TS projects, mocked packuments, and offline `.tgz` tarballs.

## Pull Requests

- Add focused offline tests for any behavior change or bug fix.
- Ensure `npm run typecheck`, `npm test`, and `npm run demo:offline` pass cleanly.
- Keep `stdout` clean when `--mcp` or `--json` is used.
