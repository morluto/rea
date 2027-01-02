# Captured website scripts and static JavaScript analysis

`export_web_scripts` bridges retained browser sources into the existing local
JavaScript analyzer. Both CLI and MCP use the same workflow. It reads a saved
`inspect_web_page` or `capture_browser_scenario` capture and writes scripts plus a
verified manifest into one caller-selected, absent directory.

## Capture and export

For passive MCP inspection, select `include_script_sources: true`. For scenarios,
select `capture.network.response_body: true`. When saving a passive CLI capture,
request complete Evidence so the file contains the records needed by the exporter.

Connect an existing page through [CDP](browser-observation.md). Replace
`TARGET_ID` with a page ID from `list-browser-targets`.

```sh
rea list-browser-targets http://127.0.0.1:9222 --json
rea inspect-web-page http://127.0.0.1:9222 TARGET_ID \
  --include-script-sources --detail complete --json > capture.json
```

In MCP, pass the capture as `capture`: the complete Evidence record, or a
`{"kind": "retained-evidence", "evidence_id": ...}` reference. A reference to
the capture's `inspect_analysis_view` summary reads the retained complete
capture it names, so a large capture returned as a summary needs no second
request. The CLI reads `capture_path`, a saved complete Evidence record or
normalized result as UTF-8 JSON.

If `capture-browser-scenario --json` returns a summary and
`evidence_bundle.path`, neither the reply nor the entire bundle is a valid
`capture_path`. To export without replaying the scenario, save the reply as
`reply.json` and extract the complete record by its parent Evidence ID:

```sh
bundle=$(jq -er '.evidence_bundle.path' reply.json) &&
  jq -e --slurpfile reply reply.json '
    .records[] | select(.evidence_id == $reply[0].summary.normalized_result.parent_evidence_id)
  ' "$bundle" > capture.json &&
  rea export-web-scripts capture.json exported-scripts --json
```

For a new capture, use `--detail complete --json` to redirect the record directly.

The capture must be a regular file. A symlink to a regular file is accepted;
directories, named pipes and device files are rejected before reading capture
bytes or creating output.

The CLI returns an Evidence record. Read
`normalized_result.analysis_input.input_path` from the JSON reply before
starting analysis. For example, with `jq`:

```sh
rea export-web-scripts ./capture.json /analysis/exported-scripts --json > export.json &&
  input=$(jq -er '.normalized_result.analysis_input.input_path // empty' export.json) &&
  rea analyze-javascript-application "$input" --json
```

If no scripts were exported, `normalized_result.analysis_input` is null
and the output directory contains only `manifest.json`. The export can still
succeed. In that case `jq -e` exits nonzero and the command chain skips
analysis. If `scripts` contains unavailable sources, read their recorded
reasons. If the array is empty for a scenario, check the `request` events
in the capture's `normalized_result.events.items`.

For example, `fetch("/app.js")` can retain the entire JavaScript response
while exporting no script. Its request has `resource_type: "fetch"`.
Loading the same URL through `<script src="/app.js"></script>` produces
a `script` request eligible for export. Use `transaction_id` to connect
the request to its retained body when the URL appears more than once.

MCP uses `export_web_scripts` with `capture` or an absolute `capture_path`, and
an absolute `output_directory`. Supply exactly one capture selector. Pass a
non-null `analysis_input` directly to `analyze_javascript_application`.

The parent directory must exist. Use a new directory for each capture; an
existing directory or symlink is rejected without overwriting its contents.
Even an empty directory created by `mktemp -d` already exists. Passing
it as the destination returns `invalid_request` with an issue on
`outputDirectory`. Use it as the parent and let REA create the child:

```sh
parent=$(mktemp -d) &&
  rea export-web-scripts capture.json "$parent/scripts" --json
```

After a successful export, reusing `"$parent/scripts"` also fails. Choose
a fresh child if you need another export.

REA creates private output, verifies every written file by digest and durable
readback, and removes its own partial output on failure or cancellation.
A failed rollback reports residual paths.

## Sources and mappings

Every source is returned inline with its URL and its script/frame identity or
request transaction and event sequence references. The result also records the
original coverage and the persisted manifest's digest and byte count.

- With `capture_path`, the manifest records the file path and the SHA-256 of
  the file bytes in `capture_path` and `capture_sha256`. A saved Evidence
  envelope must have a valid semantic identifier and matching operation.
  Its identifier appears in `source_evidence_id`. For a saved normalized
  result alone, `source_evidence_id` is null.
- With the MCP `capture` argument, `capture_path` and `capture_sha256` are
  null. `source_evidence_id` identifies the complete record that was read.

Exported `relative_path` values are relative to `analysis_input.input_path`.
The persisted `manifest.json` contains the same inline manifest fields, excluding
its own descriptor. It does not duplicate script bytes.

- Passive sources are the Debugger-exposed text encoded as UTF-8, with the
  verified source digest and source-map declaration retained. Unavailable or
  explicitly non-JavaScript sources remain unavailable.
- Scenario sources use observed requests classified as `script`, associated
  with one response event and the bytes returned by Playwright's
  `Response.body()` API for its response object. URLs never select the response.
  Playwright may load the request URL again with credentials when CDP has no
  response body, so transaction and event references do not verify that
  exported bytes came from the original network transaction. The capture and
  export manifest retain this limitation. Binary and empty retained bytes are
  written exactly.
- Ordinary query-free `.js`, `.mjs`, and `.cjs` URL paths are arranged under a
  directory for each origin, preserving their relative module layout when it
  is unambiguous.
- Competing versions, query/fragment variants, and file/directory prefix
  collisions, inline sources, and unrepresentable paths use unique isolated
  names with a stated reason. Missing competing sources also prevent selection
  of an apparently canonical version.
- An empty query or fragment still counts as a variant. A lone `main.js?`
  or `main.js#` gets `content.layout: "isolated"`. If a capture contains
  both `main.js` and `main.js?` at the same origin and path, both get
  distinct isolated files even when their SHA-256 digests match. Use each
  manifest entry's `content.relative_path` to find its bytes.
- Keep percent escapes when matching imports to exported files. For example,
  `chunk+one.js` can keep its `url-path` layout, while `chunk%2Bone.js` at
  the same origin gets an `isolated` path. Decoding the second URL before
  looking up the file can select the wrong script. To follow an import
  of `"./chunk%2Bone.js"`, [trace the importing script](website-module-trace.md)
  and use the `script_index` in its `captured_candidates` entry with
  `match: "exact-reported-url"`.
- Case-distinct URL spellings keep their relative paths when the destination
  filesystem can store both. If a later spelling collides at publication, that
  record is isolated while an earlier canonical spelling can remain. Read each
  record's `layout`, `relative_path`, and `layout_reason`; case isolation depends
  on the destination, unlike preplanned exact-path/version isolation.

## Interpretation and limits

Export does not fetch URLs or execute JavaScript. Retained Debugger sources and
response bytes do not establish execution or a complete website. Scenario
response bytes preserve Playwright's body API result; see the source-body
identity limitation above. Declared
redaction is preserved and can change JavaScript syntax; passive captures do
not report a byte-redaction flag, so that value remains unknown.

The existing analyzer inventories and parses the actual exported files. It can
resolve ordinary captured relative modules, but does not implement browser
import maps, root-relative URL loading, remote imports, or runtime behavior.
Its local resolver may strip import queries/fragments; isolated variants are
kept away from canonical paths to prevent those from selecting a different
observed version. Missing dependencies remain unknown. Source maps are not
fetched or reconstructed during export.

The export Evidence describes a derivation from the saved capture. Subsequent
application-analysis Evidence describes the local exported artifact. Their
identities and authorities remain separate.

## Verification

`npm run verify:browser:scripts` exercises active capture, exact source export,
manifest readback, query variants, and relative-module analysis through a real
browser, CLI, and stdio MCP. Set `REA_BROWSER_EXECUTABLE` to an installed
Chrome-family browser. The verifier accepts an optional installed REA entrypoint
argument for package verification. `npm run verify:browser` additionally covers
passive `inspect_web_page` export through both public adapters.

Worker sources retained by `inspect_web_page` are also exported. Their manifest
records use `kind: "worker-script"` and preserve worker target, script/context
identity, observed page relationship and module/source-map declarations. A
shared worker selected explicitly keeps unknown page ownership in the manifest.
An inline worker source map is recorded as the declaration marker `data:`.
The export does not fetch script URLs or infer ownership from equal URLs.
