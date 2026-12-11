# REA Core

REA Core is a local-first, evidence-oriented reverse-engineering scaffold. It helps an authorized researcher inventory selected software artifacts, find likely implementation paths, and preserve the observations and gaps behind an explanation.

This repository is a small reference implementation, not a complete port of [morluto/rea](https://github.com/morluto/rea). The upstream project supports a wider range of targets and has its own provider, setup, agent, and documentation ecosystems. See [the scope guide](docs/scope.md) before choosing a tool.

## What is implemented

- **JavaScript and Electron:** inventory `.js`, `.mjs`, `.cjs`, and `.jsx` files in a directory or ASAR; report literal imports, selected Electron IPC and bridge boundaries, risky web preferences, native add-ons, and source-map references.
- **Web pages:** inspect static HTML from an HTTP(S) URL or local HTML file; report forms, scripts, links, inline handlers, and endpoints found in inline or same-origin scripts.
- **Artifacts:** identify common executable and container formats from magic bytes, hash the full file, and return a bounded printable-string sample.
- **Feature triage:** rank JavaScript files by textual matches and attach their imports and Electron boundaries.
- **Evidence workflows:** summarize or page results, compare supported evidence records, retain records within MCP sessions, and export a bundle without overwriting an existing file.
- **Interfaces:** use one shared tool implementation through the command line or newline-delimited JSON-RPC MCP server.
- **REA Workbench:** a loopback-only browser UI for running local analyses, paging through Evidence, exporting records, and reopening local run history.

Every analysis requires a caller-asserted authorization basis. Results label observations and derivations, include a digest, and describe coverage, limitations, and unknowns. A digest detects accidental or later modification; it does not prove that a claim is true or that the caller is authorized.

## Requirements

- Node.js `>=22.23.4`
- No npm runtime dependencies

## Quick start

From this directory:

```sh
npm test
npm run check
node bin/rea.mjs --help
```

The commands below use `--basis owned` for an asset you own. Choose the basis that accurately describes your authorization; supported values are `owned`, `licensed`, `authorized-research`, `interoperability`, `preservation`, and `education-sample`. The caller's assertion is recorded but not independently verified.

```sh
node bin/rea.mjs analyze-javascript-application ./unpacked-app --basis owned
node bin/rea.mjs trace-application-feature ./unpacked-app --terms search,index --basis owned
node bin/rea.mjs inspect-artifact ./program.wasm --basis owned
node bin/rea.mjs inspect-web-page https://example.org --basis authorized-research
node bin/rea.mjs doctor
```

`REA_BASIS` can set the default basis for local command-line or MCP use. Do not put credentials in that variable. MCP runs over stdio with `npm start` and exposes the same tools. See [CLI and MCP notes](docs/usage.md).

Start the local Workbench with `npm run workbench` or double-click `start-workbench.cmd`. It opens a one-session URL bound to `127.0.0.1`; see [Workbench usage and security](docs/workbench.md).

## Reading a result

Treat each result as a lead for an explanation, not a complete reconstruction. Check:

1. `normalized_result` for the collected facts.
2. `coverage` to see how much of the target was examined.
3. `limitations` and `unknowns` for what this scanner could not establish.
4. `authorization` and `subject` to confirm the stated scope and target.
5. `digest` if you need to detect a changed evidence record.

To rebuild a feature, first write a behavioral specification from verified evidence and independent observation. Implement the specification clean-room in your own project, then compare behavior against permitted test cases. Do not copy proprietary code, assets, secrets, or decompiler output into a rebuild.

## Architecture

Domain contracts live in `src/evidence.mjs`, `src/scope.mjs`, and `src/errors.mjs`. Read-only providers live in `src/providers/`. Shared orchestration and tool schemas live in `src/tools.mjs`; `src/cli.mjs` and `src/mcp/server.mjs` are adapters. `src/vfs.mjs` provides bounded directory and ASAR inventory access. See [scope and limitations](docs/scope.md) and [development notes](docs/development.md).

## Responsible use

Use REA only for software you own, are licensed to examine, or are otherwise authorized to analyze. This scaffold does not bypass access controls, execute target software, or validate legal authorization. External decompilers and specialized providers are not bundled. Keep credentials out of target evidence and exported bundles.

## Upstream project

REA Core is informed by the public [REA project](https://github.com/morluto/rea), but this repository is a separate scaffold. Consult upstream documentation for its full target and provider support, platform setup, licenses, and current capabilities. Do not infer feature parity from the shared name.
