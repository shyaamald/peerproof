## Summary
- Briefly describe what changed and why.

## Checklist
- [ ] Strictly read-only (never mutates target `cwd` or runs lifecycle scripts)
- [ ] Deterministic & offline-testable (no LLM calls; tests use `fixtures/`)
- [ ] `npm run typecheck` passes
- [ ] `npm test` passes (includes bundle smoke test)
- [ ] `npm run demo:offline` passes
