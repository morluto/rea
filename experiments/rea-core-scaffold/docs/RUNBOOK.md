# REA Forge Sprint 0 Runbook

## Result

**Local scaffold demo: passed. Upstream REA Windows build: blocked because the supplied working folder is not the upstream checkout.** The available folder is `C:\Users\Alvintunchi\Downloads\rea-core\rea-core`; it has no `.git`, no `package-lock.json`, and no `scripts/rea.mjs`. It contains the smaller `rea-core` reference scaffold (`package.json` version 0.1.0). The upstream repository exists remotely, but there is no local upstream checkout to build or run from this workspace.

The two PDF prompt attachments have identical SHA-256 hashes. The two Markdown prompt attachments also have identical SHA-256 hashes. I used the Markdown text as the sprint instructions. The PDF extractor (`pypdf`) was unavailable, and package installation could not reach PyPI; the PDFs were therefore not independently text-extracted.

## Environment

Commands run from the available scaffold root in PowerShell:

```powershell
node --version
npm --version
```

Output:

```text
v26.14.0
11.21.3
```

Node satisfies the prompt's supported version requirement.

## Local sample targets

Original, locally authored sample projects are in `samples/`:

- `samples/electron/`: package metadata, main process, preload bridge, renderer, and `notes:search` IPC channel.
- `samples/website/`: static page, form, `/api/items` fetch, and a loopback-only demo server.
- `samples/game/`: small canvas game loop and keyboard handler.

Generate their evidence from the scaffold root:

```powershell
node samples/website/serve.mjs
node scripts/generate-sample-evidence.mjs
```

The server reports `REA sample website: http://127.0.0.1:4179`; an HTTP GET returned status `200`. The evidence generator reported:

```text
electron: ev_b4064378f191736a -> samples\out\electron.evidence.json
game: ev_f5c24502222c840c -> samples\out\game.evidence.json
website: ev_10222c2db169e17e -> samples\out\website.evidence.json
```

Each saved Evidence record passed `verifyEvidence()`. Electron coverage found the `notes:search` IPC channel and `notes` context bridge. Game coverage included its one JavaScript module. Website inspection found `/api/items` in its same-origin script. These are observations by the local scaffold providers, not upstream REA results.

## CLI and MCP checks

```powershell
node bin/rea.mjs --version
node bin/rea.mjs doctor
npm test
npm run check
```

Version output: `0.1.0`. Doctor returned `ok: true` with Node, digest, canonical JSON, and tool catalog checks passing. Test results: 15 total, 14 passed, 1 skipped, 0 failed. The symlink test skipped because this Windows environment returned `EPERM` when creating a symlink. Syntax check passed.

The test suite's `MCP over stdio: handshake, catalog, tool call, retained evidence, errors` case exercised initialize, tools/list, analysis, evidence retention/export, and error responses and passed.

## Upstream commands not run

The sprint acceptance commands cannot run from this folder:

```powershell
npm ci
npm run build:cached
node scripts/rea.mjs --version
node scripts/rea.mjs doctor
node scripts/rea.mjs mcp
```

Reason: there is no upstream `package-lock.json` or `scripts/rea.mjs` here, and `build:cached` is not a script in this scaffold package. I did not replace this scaffold with upstream source or claim that it is equivalent to upstream REA.

## Known gaps

- Sprint 0's upstream build and upstream CLI/MCP remain unverified on this Windows machine.
- Sample Evidence was produced by the local reference scaffold, not upstream REA.
- The website inspection is static HTML and same-origin script inspection; it is not Playwright capture or a saved HAR.
- No Ghidra, IDA, Hopper, JADX, or native binary workflow was tested.
- The PDFs are byte-identical to each other, and the Markdown prompts are byte-identical to each other, but the PDFs could not be independently extracted in this network-restricted environment.

The Sprint 0 local-scaffold demo command was run in this Windows session. Sprint 1 and later work still depends on the upstream checkout for full target coverage; this runbook records the local demo output and the explicit upstream blocker.
