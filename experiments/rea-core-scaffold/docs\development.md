# Development

## Checks

```sh
npm test
npm run check
```

The test suite exercises evidence integrity, authorization, artifact classification, directory/ASAR analysis, static web extraction, feature ranking, comparison, views, CLI behavior, and MCP stdio workflows. Platform permissions may prevent symlink tests; those tests skip only when the host denies symlink creation.

## Adding a provider

1. Define its target boundary and limitations in `docs/scope.md`.
2. Keep target-specific code under `src/providers/` and return Evidence through `makeEvidence`.
3. Resolve and record the caller's authorization basis before reading a target.
4. Preserve partial facts and report skipped inputs, unknowns, and bounded coverage.
5. Register the tool schema and shared invocation in `src/tools.mjs`; CLI and MCP should use that one path.
6. Add focused tests for the provider boundary and a CLI or MCP workflow.

Clean-room reconstruction starts from a written behavioral specification. Builders must not receive decompiled code, proprietary assets, keys, or secrets.
