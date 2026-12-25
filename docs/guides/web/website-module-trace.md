# Captured website module relationships

`trace_web_module_imports` / `rea trace-web-module-imports` traces one script's
outgoing native ES imports and re-exports from an
[exported capture](website-script-export.md). It verifies the selected source's
SHA-256 and byte count, preserves browser URL identities, and returns every
matching capture candidate inline. It does not refetch website assets.

## Select the source and context

Provide a caller-supplied Chromium executable supporting `import.meta.resolve`.
REA does not install or upgrade a browser. Real verification covers Linux x64;
other hosts have not received this feature's real workflow verification.

```bash
REA_BROWSER_EXECUTABLE=/absolute/path/to/chrome \
  rea trace-web-module-imports /analysis/export/manifest.json 0 \
  --importer-url 'https://example.test/app/main.js?build=2#entry' \
  --import-map-path /analysis/import-map.json \
  --import-map-base-url https://example.test/maps/ \
  --json
```

Unavailable scripts still occupy positions in the manifest. To list
traceable files with their original indices, number the entries before
filtering them:

```bash
jq -r '.scripts | to_entries[] | select(.value.content.state == "exported")
  | [.key, .value.content.relative_path] | @tsv' /analysis/export/manifest.json
```

For example, if the first of two scripts is unavailable, the only exported
file has index 1. Index 0 returns `capability_unavailable` with
`details.reason: "selected_source_unavailable"`. Index 2 returns
`invalid_request` with `reason: "out_of_range"` and `maximum: 1` in
`details.issues`.

The CLI resolves a relative manifest path against the current working
directory. To use an import map, supply both `--import-map-path` with an
absolute local path and `--import-map-base-url` with the HTTP(S) base used
to resolve entries. Omit both flags to trace without a map.

The trailing slash matters when the map base names a directory. With the
example above and `{"imports":{"lib":"./lib.js"}}`, `import "lib"` resolves
to `https://example.test/maps/lib.js`. Changing only the map base to
`https://example.test/maps` resolves it to `https://example.test/lib.js`.
In both cases, an unmapped `import "./local.js"` resolves against the
importer URL to `https://example.test/app/local.js`.

In MCP, use absolute local paths for `manifest_path` and `import_map.path`:

```json
{
  "manifest_path": "/analysis/export/manifest.json",
  "script_index": 0,
  "importer_url": "https://example.test/app/main.js?build=2#entry",
  "import_map": {
    "path": "/analysis/import-map.json",
    "base_url": "https://example.test/maps/"
  }
}
```

`script_index` is zero-based in `manifest.scripts`. If `importer_url` is omitted,
the trace selects the reported source URL. An inline script's document base
cannot be established from that URL alone; choose the context explicitly when
known. `import_map` is optional and reads local JSON only. Its exact bytes and
base URL are retained; selecting it does not prove the map was installed in the
captured page. HTTP(S) importer contexts without URL userinfo are supported initially.
An unusable reported URL leaves the importer context unavailable; supply
`importer_url` explicitly when its value is known. An explicitly supplied malformed
URL is reported against that input field. URLs using unsupported schemes remain
capability limitations.

## Interpret the evidence

- Static imports, re-exports and literal dynamic imports receive the native
  engine's resolved URL or exact rejection message. Empty strings are retained.
- An empty `captured_candidates` array can also mean Chromium rejected the
  import. For example, suppose `https://app.test/main.js` imports
  `"./local.js"` and the capture includes `https://app.test/local.js`.
  Without an import map the trace finds that candidate. With
  `{"imports":{"https://app.test/local.js":null}}`, Chromium blocks the
  import. The command still succeeds, but the entry has
  `resolution.state: "rejected"` and no candidates. Check
  `resolution.message` before recapturing the dependency.
- Computed dynamic imports retain their expression and source positions with
  `computed-specifier` unknown resolution. For example, neither
  `const path = "./dep.js"; import(path)` nor `import("./" + "dep.js")`
  produces a literal specifier. If these are the only imports,
  `normalized_result.engine` is `null` because there is nothing to resolve.
  A template without substitutions, such as ``import(`./dep.js`)``,
  does supply a literal specifier for native resolution. Inferred bundler
  IDs are excluded from native import claims.
- Check `normalized_result.source.path` before interpreting an empty
  `imports` array. For example, `export_web_scripts` saves a response from
  `https://example.test/main.ts` under `isolated/` with a `.js` extension.
  If its entire body is `import type { A } from "./a.js";`, the trace
  succeeds with `parser.state: "unparseable"` and `imports: []`. The
  dependencies are unknown. The reported URL does not select the grammar.
- In a selected local `.ts` file, `import type { X } from "./a.js"` produces no
  import record. Moving `type` inside the braces, as in
  `import { type X } from "./a.js"`, retains `./a.js` for native resolution.
  The same distinction applies to `export type` and inline type re-exports.
  Check `normalized_result.parser.diagnostics`: without compiler options,
  REA cannot tell whether the emitted code keeps a side-effect dependency.
- Locations use UTF-16 offsets and columns, with one-based lines. Parse recovery
  diagnostics and unparseable input are explicit.
- An `exact-reported-url` candidate matches the entire resolved URL, including
  its query and fragment. For the weaker `response-url-without-fragment` match,
  REA removes the fragment from the **resolved import URL** and compares it
  with the reported URL of each `scenario-response`. For example, an import
  resolving to `dep.js?v=1#one` can match a response at `dep.js?v=1`, but
  not a response at `dep.js?v=1#two` or a `page-script` at `dep.js?v=1`.
  All matching versions are returned. The trace selects none as canonical.
- Candidate metadata remains reported capture evidence; only the selected
  source's bytes are reverified. Missing/lazy targets can resolve successfully
  with no captured candidate. Every relationship reports execution as unknown.
- Source-map declarations remain declarations; this operation does not read or
  invent map bytes, original-source mappings, worker ownership or UI causality.

The selected source is loaded from `files/` under the manifest's current
directory. Relocation retains the manifest's originally reported paths and the
actual current source path separately. Unsafe paths, symlink source directories,
nonregular files, wrong digests/sizes and malformed UTF-8 fail explicitly.
Malformed source bytes or unsafe source paths declared by the manifest are
artifact failures. Malformed caller-selected manifest or import-map files identify
the supplied input field.

## Engine and lifecycle

An owned temporary browser context runs REA's trusted resolver stub. The selected
application is parsed as data and is never executed by this trace. Page requests
are fulfilled with REA's synthetic document/stub or blocked; no website asset is
downloaded. This does not establish an OS sandbox or browser-wide network
containment. The engine version and native report are retained in Evidence.

Sources without literal imports do not acquire a browser. The manifest, source
and import map have 32 MiB, 16 MiB and 4 MiB input limits. Native resolution has
one 20-second deadline; cleanup may extend that deadline. One renderer is
requested, and there is no aggregate host memory-limit claim. Cancellation
closes only the owned browser; cleanup failure cannot return a successful trace.
Chromium keeps its sandbox, except under Termux on Android, which always
launches it without one. On hosts that cannot provide one, such as root in a
container, `REA_BROWSER_NO_SANDBOX=true` launches it without the sandbox; the
variable does not enable an REA security boundary.

See [testing](../../development/testing.md) for the native loading oracle and CLI/MCP real lane.

The selected local source filename supplies the parser grammar. JavaScript files
retain native dynamic imports even in relational expressions; TypeScript files
use the shared TypeScript grammar and omit erased import-type expressions from
runtime module tracing. Historical-source import retains those type dependencies
separately. Parser observations and native URL resolution do not prove execution.
