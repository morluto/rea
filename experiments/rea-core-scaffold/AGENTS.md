# Repository Guidelines (REA Forge / rea-core)

Adapted from the upstream REA `AGENTS.md` (File 1.02 of the bundle). Keep it short; link to docs rather than duplicating them.

## Product and authority
- Local-only reverse-engineering tool with shared CLI/MCP workflows. Distinguish **observations, derivations, inferences and unknowns**; preserve Evidence provenance through both adapters.
- Every analysis records a lawful `basis`. No basis, no analysis.
- Configuration changes are additive and idempotent, with backups. Installers never install unrelated software. Ghidra and IDA are bring-your-own.
- Never persist credentials or the ambient environment. Redact values marked sensitive; do not infer secrecy from names.

## Architecture
- Dependencies flow inward: domain and contracts, provider adapters, shared application workflows, CLI/MCP adapters, composition. Keep engine-specific code out of domain and application layers.
- Give each resource one owner. Retain ownership of anything whose cleanup failed; a PID or path alone does not prove ownership.
- Parse unknown boundary values once, at the owning boundary. Preserve partial facts and explicit unknowns when normalization loses information.
- Fix the producing representation before adding downstream repairs. After confirming a bug, search sibling adapters for the same root cause.

## Performance order
1. Agent tokens and context: smallest sufficient answer, paging, summaries, retained Evidence.
2. Analysis time: cache keys must cover every result-affecting input.
3. CPU and memory: bound concurrency and retained state.

## Development
- `npm ci`, `npm test`, `npm run check`. Run only checks that exist; report only checks that ran.
- Feature docs live in `docs/specs/<domain>/<feature>/{spec,plan,tasks}.md`; decisions in `docs/adr/<domain>/<slug>.md`.
- Tests: prefer real CLI/MCP workflows, then boundary integration, then goldens. Report unverified coverage explicitly.
- Conventional Commits. Mark breaking changes with `!` or a `BREAKING CHANGE:` footer.

## Clean-room rule for rebuilds
Builders implement from the written behavioral spec only. They never receive decompiled code, proprietary assets, keys or secrets.
