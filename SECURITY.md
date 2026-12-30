# Security Policy

## Security Model

`peerproof` is strictly read-only:

- It never modifies `package.json`, lockfiles, or source files inside the inspected `cwd`.
- It never executes `npm install`, child package managers, or package lifecycle scripts.
- Tarballs downloaded from the registry are parsed strictly in memory (`node:zlib` + pure TypeScript tar reader) and path traversal (`..`) entries are rejected.
- Registry HTTP caches are written outside the target `cwd` (defaulting to `<os.tmpdir()>/peerproof-cache`).
- MCP `stdio` mode logs diagnostics only to `stderr`.

## Reporting a Vulnerability

Please report security vulnerabilities privately using GitHub Security Advisories:

https://github.com/shyaamald/peerproof/security/advisories/new

Please include reproduction steps, Node version, and `peerproof` version. Do not open a public issue for unpatched security vulnerabilities.
