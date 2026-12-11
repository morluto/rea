# CLI and MCP usage

## CLI

Run `node bin/rea.mjs --help` for the command list. Analysis commands accept `--basis <value>` or the `REA_BASIS` environment variable. A basis is required on every analysis path. Inputs and evidence are read locally except when `inspect-web-page` is given an HTTP(S) URL.

`inspect-analysis-view` accepts one JSON request file or `-` for stdin. A request names an evidence source and either a `summary` view or a bounded `page` view. `compare-artifacts` accepts two evidence JSON files. `--timings` writes command timing to stderr so stdout remains machine-readable.

## MCP

`npm start` runs the stdio server. Use `tools/list` to discover the same catalog available through the CLI, then call tools with their declared schemas. Evidence produced during a session can be referenced by ID, viewed, or exported to a new bundle path. The server processes requests in arrival order so retained session state remains deterministic.

## Evidence file handling

Evidence digests cover canonical JSON content. Do not edit a record by hand; create it again with the producing tool. Bundle export uses create-only semantics and refuses to replace an existing path. Evidence files can include local paths, package metadata, snippets, endpoint names, and other target-derived information. Inspect a bundle before sharing it.
