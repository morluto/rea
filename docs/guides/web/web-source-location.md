# Captured website source locations

Use `trace_web_source_location` to find the original source position for a line
and column in a captured script. REA checks the saved manifest, script, and map
bytes and reports the matching segments. The trace runs offline using local
files. A map can identify an original position even when it omits source text.

## Choose a retained script and local map

1. [Export the captured scripts](website-script-export.md) with
   `export_web_scripts`. Use the saved manifest and find the script's zero-based
   index in its `scripts` array.
2. Select the local source map for that script. The result records your
   selected pair. Deployment authenticity and execution remain unverified.
3. Supply the absolute map URL that REA should use to resolve source names.
   You can also use an absolute virtual or file URL.

To reproduce a successful browser map lookup from
`analyze-web-bundle --fetch-source-maps`, find the map in the complete result's
`normalized_result.observations.source_maps.items`. Save its `artifact.text`
as the local map. Choose its URL context by how REA collected the map.

- For a fetched map, use `effective_url`. REA can follow a redirect before it
  receives the map. The earlier `declared_url` can resolve the same source name
  to a different location.
- For an inline map, `declared_url` is `"data:"` and `effective_url` is `null`.
  Match the map's `script_key` to a manifest `page-script` entry's
  `source.script_key`. Use that entry's `url` as the map URL. A missing script URL
  leaves the base for relative sources unverified.

For example, `/src/app.js.map` redirects to `/maps/v1/app.js.map?revision=2`
on the same origin. With no `sourceRoot`, the effective URL resolves
`../src/original.js` to `/maps/src/original.js`. The declared URL resolves it
to `/src/original.js`. Compare the trace's `matches[].resolved_url` with
`original_sources[].source` from the browser result.

For an inline map in `https://example.test/js/app.js`, use that script URL.
A map with no `sourceRoot` resolves `src/original.ts` to
`https://example.test/js/src/original.ts`.

## Trace one generated position

Use a one-based generated line and a zero-based column measured in UTF-16 code
units. This example selects the start of the first line of script `0`.

```bash
rea trace-web-source-location \
  /analysis/scripts/manifest.json 0 \
  /analysis/app.js.map 'https://example.test/maps/app.js.map?v=7#context' \
  1 0 --json
```

Pass the manifest, script index, map path, map URL, line, and column in that
order. The CLI resolves relative file paths from the current working directory.
To trace the same point through MCP, call `trace_web_source_location` with
absolute local paths in `manifest_path` and `source_map.path`.

```json
{
  "manifest_path": "/analysis/scripts/manifest.json",
  "script_index": 0,
  "source_map": {
    "path": "/analysis/app.js.map",
    "url": "https://example.test/maps/app.js.map?v=7#context"
  },
  "generated_position": { "line": 1, "column": 0 }
}
```

Read `lookup.matched_generated_position` and `matches` in the result. To page
matches or read a portion of the embedded text, follow
[compact delivery and retained source text](#compact-point-delivery-and-retained-source-text).
Use [import tracing](website-module-trace.md) to inspect outgoing native module
edges.

## Meaning of the evidence

REA checks the requested position against the retained script before looking
up a mapping. The end of a line is selectable. For example, a line containing
`//😀` followed by CRLF ends at column 4. The emoji takes two UTF-16 code
units and the line break adds no columns. Column 5 returns `invalid_request`
even if the map has an earlier segment. For a missing line or column, read
`details.issues[].path` and `maximum` to correct the selection.

For a valid point, lookup follows the greatest generated position less than
or equal to the selected point, across lines, and returns **every** segment
at that position.
It includes generated-only mappings. This follows
[ECMA-426 GetOriginalPositions](https://tc39.es/ecma426/#sec-getoriginalpositions),
with one-based lines in REA's public contract. A point result does not establish
coverage of a source range, execution or UI causality.

A successful lookup can return no original position. For example, with
`mappings: "CAAA,C"` and one source, inspect the complete `normalized_result`
on generated line 1:

- At column 0, `lookup.matched_generated_position` is null and `matches` is
  empty. The first segment starts at column 1.
- Column 1 maps to the original source.
- Columns 2 and 3 both select the segment at column 2. Its state is
  `generated-only`, so neither point inherits the original position from
  column 1.

When selecting a point from an indexed map, both fields in a section's
`offset` are zero-based. The column offset applies only to the section's
first generated line. For example, a single section with
`offset: { "line": 1, "column": 2 }` and `mappings: "AAAA;AACA"` in its
embedded map starts at CLI line 2, column 2. Selecting line 2, column 1
returns no matches. On line 3 the next segment already starts at column 0,
as shown by `lookup.matched_generated_position`.

Adjacent indexed sections may contribute mappings at the same generated
position. Those candidates are retained together, with their own section,
source, name and embedded-content identities. A mapping strictly after the
following section's start remains an invalid overlap.

Mapped entries preserve the raw source name/root, section path, section-local
source index and flattened index. Duplicate URLs remain distinct, including
entries with different embedded contents. Missing source names retain a null
resolved URL. Original coordinates outside embedded text retain the reported
coordinates and a null offset.

When `original_position.offset` is null, check `content_position` in the
same object. For example, a map with three sources,
`sourcesContent: [null, "", "x"]` and `mappings: "AAAA,ACAA,ACAE"`
returns three matches at generated line 1, column 0:

- The first source has no embedded text, so its position is
  `content-unavailable` and the offset is null.
- The empty string has a valid position at line 1, column 0.
  Its offset is `0` and its position is `verified-in-embedded-text`.
- The last mapping points to column 2 of the one-character source.
  Its position is `outside-embedded-text` and its offset is null.

An `ignored: true` match still includes its mapping and any embedded source.
Check the section-local `source_index` against that map's `ignoreList`.
For example, with `sources: ["same.ts", "same.ts"]` and `ignoreList: [1]`,
only the second entry is marked ignored. If the map also declares
`x_google_ignoreList: [0]`, REA uses that list only when `ignoreList` is
absent. An explicit `ignoreList: []` leaves both entries unmarked.

Embedded content hashes identify the UTF-8 encoding of the decoded
`sourcesContent` string, including its line endings. They do not identify an
independently captured original file. Raw map text is retained in Evidence's
`raw_result`, including unknown extensions; these extensions are not interpreted.
Capture context and source Evidence links accompany independently verified
selected file identities.

### Compare reported and resolved source names

REA resolves `sources` and `sourceRoot` with the ECMA-426 URL parsing rule.
Repeated path separators remain part of the resolved URL. A non-empty
`sourceRoot` prefixes each source. REA adds a slash if the root lacks a trailing
slash. With an empty, null, or omitted root, REA resolves the source against
the map URL. This covers webpack 5 and tsc maps with `"sourceRoot": ""`, as in
Chrome, Firefox, and the pinned codec.

Check `matches[].reported_source_root` even when `reported_source` looks like
an absolute URL. For a map at `https://example.test/maps/app.js.map` with
`sourceRoot: "../src"`, a source named `https://static.test/util.ts` has
`resolved_url: "https://example.test/src/https://static.test/util.ts"`.
With an empty root, the same source resolves to `https://static.test/util.ts`.
Use the reported name to find the original map entry. Compare resolved URLs
to check whether the reported locations match. Equal URLs can still represent
separate declarations or different embedded text.

## Adapter and resource boundaries

The adapter uses the locked upstream
[`@jridgewell/trace-mapping` 0.3.31](https://github.com/jridgewell/trace-mapping)
without modifying its code. It validates map/VLQ structure before allocation,
normalizes nested indexed offsets, decodes and validates each leaf's mappings,
and traces those validated rows directly, retaining raw declaration identity. It supports regular
maps and inline indexed sections. Numeric `version: 3` is required on the root
and every embedded map, including indexed ancestors. Invalid embedded headers
report their section path and cannot produce descendant mapping facts. This
uses the rejection option for version errors allowed by
[ECMA-426](https://tc39.es/ecma426/#sec-DecodeIndexSourceMap).
Equal section starts and mappings at the next section's start are allowed;
decoded mappings strictly past the next or an enclosing section boundary are rejected.
External section URLs return an actionable
unsupported-profile error. This is a defined decoder profile, not a claim to
implement every current source-map extension.

One owned Node subprocess decodes the map. Its private request directory is
removed before success is returned. Only this child's inherited `NODE_OPTIONS`
is removed; explicit V8 flags set a 192 MiB old-generation and 8 MiB semi-space
budget, one V8 worker and `decode_timeout_ms` (default 20000). These are the defaults: select `source_map_limits.codec_heap_mib` for a different heap request. Reported actual V8 heap limits
are checked. These are heap limits, not an aggregate process RSS limit. When
REA runs on Bun, the subprocess is Bun, which ignores these V8 flags: `runtime`
records `id: "bun"`, the Bun version, its Node.js compatibility version and a
null `v8_heap_limit_bytes`. On Windows, the codec's owned Job Object then
limits its committed memory to the selected codec heap request plus a 512 MiB
reserve for Bun itself (704 MiB with the default request); `process_memory_limit_bytes` records that limit, the
limitations state it, and reaching it returns `resource_constraint` with
`codec_process_memory_limit_bytes`. Elsewhere Bun has no enforced codec limit:
`process_memory_limit_bytes` is null and the limitations state that no codec
heap limit is established. Cleanup may extend the deadline and an unconfirmed
cleanup overrides success with `cleanup_incomplete` and the owning
operation/resources.

The decoder releases its owned codec process before removing the private request
directory. A cleanup failure reports only the owners still pending: the process
run token while process release is unconfirmed, and the directory until removal
succeeds. A later successful retry settles every error bound to that command;
historical failure diagnostics remain available.

Complete evidence defaults to an 8 MiB map, 32 MiB codec reply and a shared
262144-record decoder budget. Generated rows, mapping segments, leaf maps,
source and name declarations, `sourcesContent` entries and indexed sections all
consume this budget. Generated rows and mapping segments also each have a
262144 limit; indexed maps default to 64 nested section levels. Select per-call
`source_map_limits` to change these admissions. Exceeding a budget returns an explicit
failure without partial mappings. The existing 32 MiB manifest and 16 MiB selected
script boundaries also apply. No global toolchain or browser configuration changes
are made.

## Compact point delivery and retained source text

Summary delivery is useful for large point answers. Complete output can answer
a small-map task with fewer calls.

Automatic delivery and recovery follow the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget).
Complete delivery includes raw map text and embedded source content.

Select `detail: "summary"` in MCP, or `--detail summary` with
`--evidence_output /analysis/source-point.json` in CLI, to retain the same complete
Evidence and return body-free point metadata. Summary includes source/map/manifest
identity, requested and matched generated positions, original source positions,
content digests and sizes, match count, runtime qualifications and limitations.
MCP returns the summary Evidence directly; its `normalized_result.parent_evidence_id`
identifies the complete parent. CLI returns `{ summary: <Evidence>, evidence_bundle:
{ path, bytes } }`; read `summary.normalized_result.parent_evidence_id` and use the
published bundle path for later views. The receipt byte count describes the written
complete Evidence bundle.
Delivery selection does not enter that parent's analysis parameters or change its ID.

Summary returns the first metadata page (up to 64 matches and 1 MiB), with explicit
`coverage.total`, `coverage.next_offset` and `coverage.exhausted`. Every equal-position
alternative remains in the parent, including duplicate reported names, distinct
indexed-section/source indexes and generated-only segments. Page exhaustion describes
the retained lookup alternatives; execution and deployment authenticity remain unknown.
For each subsequent page, pass `coverage.next_offset` as `view.offset` to
`inspect_analysis_view` with the same retained parent. Stop when it is `null`.
The byte allowance can shorten a page, so advancing by the requested limit
can skip matches. For example, if the first page reports `next_offset: 1`,
continue with:

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "<parent_evidence_id>"
  },
  "view": {
    "kind": "source-location",
    "collection": "matches",
    "offset": 1,
    "limit": 64
  }
}
```

Source text is explicit. Select `collection: "source-text"`, an original
`match_index` from the metadata page, and UTF-16 `offset`/`limit` (default 0/1024).
For a snippet around the mapped point, use its `original_position.offset` when
known. The result preserves content digest/size and total code units, returns only
the selected text, and reports text-page coverage. Unretained or generated-only
content returns `item: null` and unavailable coverage. An offset splitting a
surrogate pair is rejected. A page can end early to keep a pair together.

For example, reading `a😀b` at `offset: 0` with `limit: 2` returns only
`a`. Continue at `coverage.next_offset` (1), keeping the same match and
limit. The next page returns `😀` and advances to 3. Adding the requested
limit to the first offset would land at 2, inside the pair, and fail with
`invalid_request`. If a page starts at the emoji and `limit: 1` fails,
raise the limit to 2 and retry at the same offset.

Both collections accept `max_bytes` (default 1048576), independently of their
row/code-unit limit and MCP response limits. A byte refusal names the allowance
and retained parent: select a smaller page or increase `max_bytes`, then retry
without decoding again. A large individual identity may require a larger view
allowance or complete export. Complete map text and diagnostics remain in the parent.
An optional `view` can accompany `detail: "summary"` on the initial trace, returning
that selected page immediately. If the initial CLI page exceeds `max_bytes`,
use `details.reported_limits.evidence_reference` as the source for the next
`inspect-analysis-view` call. It points to the saved bundle. If the bundle could
not be written, use `details.partial_observation` as the Evidence in an inline
source instead. `view` with complete delivery is rejected before artifact
acquisition. Summary also refuses before acquisition when MCP session
retention is unavailable. Omitting the CLI `--evidence_output` option prevents
acquisition. Supplying an occupied path can instead fail at publication,
leaving the existing file untouched. Do not use that file as the parent.

For example, if a 1024-byte initial matches page failed with
`resource_constraint`, save the JSON error as `error.json`. When either
source above is present, retry the view with a larger allowance.

```sh
jq -e '{source: (.details.reported_limits.evidence_reference //
                 {kind:"inline", evidence:.details.partial_observation}),
        view: {kind:"source-location", collection:"matches", max_bytes:65536}}' \
  error.json > retry.json &&
  rea inspect-analysis-view retry.json --json
```

These views read retained facts even after the original map is removed. CLI can read
the saved parent with `inspect-analysis-view` and an `evidence-file` source pointing
to the written bundle; select its `evidence_id` when the bundle has multiple records.
MCP can export the complete session with `export_evidence_bundle`. A complete MCP
response that exceeds transport admission retains its parent and supplies a
`source-location` matches continuation.

## Selecting budgets and recovering the same map

Both `trace_web_source_location` and `analyze_web_bundle` accept an optional
`source_map_limits` object. Omitted fields retain the defaults above and stay
omitted in Evidence parameters. An update applies on the next call without a
REA restart. Failure text names the exact field, effective value, supported
range and next action; increasing a deadline does not change any of these
budgets.

| Field              | Default  | Scope                                                                                 |
| ------------------ | -------- | ------------------------------------------------------------------------------------- |
| `map_bytes`        | 8388608  | Local selected map admission, enforced before reading and again by the codec          |
| `output_bytes`     | 33554432 | Complete local request/reply or aggregate fetched-map representation                  |
| `decoded_rows`     | 262144   | Generated rows before upstream allocation                                             |
| `decoded_segments` | 262144   | Mapping segments before upstream allocation                                           |
| `decoded_records`  | 262144   | Shared structural work across leaves, declarations, rows, segments and sections       |
| `section_depth`    | 64       | Indexed-section nesting                                                               |
| `codec_heap_mib`   | 192      | Local codec old-generation request; process-memory enforcement remains host dependent |
| `fetch_bytes`      | 67108864 | Aggregate response bytes and, independently, resolved-identity bytes                  |

The local map admission defaults to 8 MiB. Complete Evidence retains the raw map
text. When an automatic summary includes `structuredContent.delivery.next.arguments`,
pass those arguments to `inspect_analysis_view`. Use `export_evidence_bundle`
to export the retained record when available. You can also request complete JSON
through CLI.
To request only point metadata or a selected text page, use
[compact point delivery](#compact-point-delivery-and-retained-source-text).
Browser collection uses its own limits.

Local tracing accepts all listed fields except `fetch_bytes`. Bundle fetching
accepts all except `map_bytes` and `codec_heap_mib`: it uses its existing
inspection process rather than launching the local codec. Unsupported fields
are rejected rather than silently ignored. Byte fields are bounded below
Node's single-string representation ceiling, record fields by the signed
32-bit decoder coordinate range, section depth by the same supported count range and shared structural admission,
and heap requests by the existing 128..16384 MiB worker envelope. These bounds
remain independent; a larger map can require a larger encoded request budget
and codec heap, and the outer MCP client still owns its receive buffer/deadline.

A trace of line 1 can exceed the row limit even with only one mapping.
For example, `mappings: "AAAA"` fits `--source-map-decoded-rows 1`, but
`mappings: "AAAA;"` adds an empty second row. The CLI exits with code 1
and reports `code: "partial"`. The file identities in
`details.partial_observation` identify the inputs to the incomplete
analysis. Check `details.limit.parameter` for
`source_map_limits.decoded_rows` and `details.limit.cli_flag` for the
option to change. Retrying this map with `--source-map-decoded-rows 2`
admits both rows without changing the requested position.

For example, a valid 10 MiB selected local map can be retried with:

```json
{
  "source_map_limits": { "map_bytes": 16777216 }
}
```

Keep the original manifest/map/point selection in that retry. The CLI spelling
is `--source-map-bytes 16777216` for the same 16 MiB allowance.
The other local flags are
`--source-map-output-bytes`, `--source-map-decoded-rows`,
`--source-map-decoded-segments`, `--source-map-decoded-records`,
`--source-map-section-depth` and `--source-map-codec-heap-mib`.
`analyze-web-bundle` instead offers `--source-map-fetch-bytes` and the shared
output/record/depth flags. Raising only `decoded_records` does not raise the
independent row or segment budgets. A failure before local decoding produces
a valid report leaves point evidence unavailable. Cancellation or incomplete
cleanup after decoding can retain the finished report in partial Evidence.
Wait for retained cleanup to settle before retrying.

## Browser collection results

Browser bundle collection uses absolute section offsets for nested inline maps.
If caller cancellation stops browser map fetching after some items complete,
the failed bundle request retains those items with the captured page in partial
Evidence and marks bundle analysis `not_performed`.
An enclosing column offset contributes only when the nested section starts on
that enclosing section's first generated line. Parent boundaries still constrain
preceding browser mappings when a nested section starts with a gap or has no
child leaves: mappings at the boundary are retained, and mappings past it are rejected.
Raw map text, original source identities and the dedicated decoder
profile are preserved.

Browser `original_module_edges` carry a `declaration_index` joining each edge to
its `original_sources` declaration, including repeated source URLs across indexed
sections. Imports are deduplicated within each declaration. Each mapping row
likewise carries its section-local `source_index` and the `declaration_index`
of the original source it maps to.

Browser collection defaults to 64 MiB of map responses per inspection and
preflights indexed sections, sources, names, generated rows and mapping segments
against a 262144-record decode budget before decoding validated leaf mappings. Indexed maps
default to 64 nested levels. These structural limits bound decoded object
growth while preserving large embedded `sourcesContent` strings within the
response-byte budget. It also bounds the expanded inline evidence to 32 MiB
across the inspection, checking resolved source identities and mapping rows
before publishing them, and bounds raw resolved-source identities to 64 MiB
before upstream materializes their arrays. Exceeding either decoder budget
returns a `fetch_failed` item while retaining other maps. Decoded coordinates
and source/name indexes are validated per map; a malformed map is reported as
`invalid` without discarding earlier or later maps.
Collection reserves each requested map's failure context before fetching it.
When the aggregate inline-result budget cannot reserve another item, remaining
requests are left unprocessed and reported as unknown through the top-level
`limitation`; `requested` retains the full count and `processed` counts returned
items.
Malformed UTF-8 map responses are reported as invalid rather than repaired with
replacement characters.
For browser fetching, an `invalid` map or structural or decoder capacity
failure has `artifact: null`, empty decoded arrays, and an explicit limitation.
An `invalid` map was always read in full, so it always carries
`response_identity`; a `fetch_failed` item carries it only when its bounded
response body was read in full. It records that body's SHA-256 digest and byte
count after HTTP content decoding and before UTF-8 decoding. It is not a digest
of partial reads or a claim that the map was valid. Malformed text is omitted so
it does not consume the 32 MiB inline budget needed by later valid maps. A
response whose text cannot fit that budget is refused before JSON parsing and
source-map decoding, and retains the same
completed-body identity. Successful and partial maps keep their full original
text, including BOM and XSSI framing; only their parsing view removes it.

## Verification

Focused tests cover duplicate mappings, indexed offsets/overlap/local indexes,
32-bit VLQ overflow, nullable content, UTF-16/CRLF positions, immutable artifact
identity, cancellation, late output closure, cleanup failures, SDK schemas and
public CLI behavior. The actual codec process is exercised on the test host.

The optional `verify:browser:source-maps` lane compiles a source-owned TypeScript
fixture with isolated esbuild 0.25.10, serves it to real Chromium, captures and
exports the actual response, then checks the original compiler point and exact
retained content through CLI and stdio MCP. It can target an installed package.
Only this lane requires Chromium and the fixture compiler. Linux x64 is the real
workflow covered by the dedicated CI job; other host workflows remain unverified.
