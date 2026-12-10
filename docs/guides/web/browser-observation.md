# Website observation with CDP

Captured Debugger sources can be exported for REA's existing static JavaScript
analysis with `export_web_scripts`. See [captured website scripts](website-script-export.md)
for the capture options, source mappings, and browser/local resolution limits.
Use [captured module relationships](website-module-trace.md) to resolve one
exported script's native imports under an explicit URL/import-map context.

REA can attach to a user-owned Chrome-family browser through the Chrome DevTools Protocol (CDP) and produce bounded Evidence about an existing page. This is a passive reverse-engineering capability, not a general browser automation or remote-control surface.

For request/response bodies and traffic debugging, see
[Fiddler Everywhere captures and MCP](web-network-captures.md#reading-fiddler-captures-saz).
Inspect native SAZ or HAR 1.2 offline with REA, or connect Everywhere's separate MCP server.

HTTP discovery and browser WebSocket inputs require an explicit port. An
explicit default `:80` remains valid and is retained in the canonical endpoint;
omitting the port remains invalid. HTTP `/json/list` discovery preserves usable
siblings when optional metadata is malformed: attachment becomes unknown and
row/field diagnostics appear in `limitations`. Target identity and socket
authority are validated independently before selection and connection.

## Shipped surfaces

- `list_browser_targets` / `rea list-browser-targets` discovers all eligible page targets at the endpoint by default, with an optional exact-origin filter.
- `inspect_web_page` / `rea inspect-web-page` captures DOM structure, accessibility nodes, scripts, resources, safe response/DOM metadata, attach-window network and console metadata, WebSocket frame sizes, workers, quota, and optionally selected storage key names, redacted storage-content fingerprints, or script sources.
  An MCP call that omits `detail` returns the capture inline when its Evidence
  fits the [agent result budget](../../reference/limits-and-recovery.md#agent-result-budget). A larger capture is retained, and the call returns a
  summary with the small sections and counts. On a local page with 2,000 list
  rows, 200 buttons and three libraries, the complete result was 4.6 MB, mostly
  6,423 DOM nodes and 10,614 accessibility nodes; the summary was 12.5 KB.
  Page `dom` (`node_names`), `accessibility` (`roles`), `console` (`types`),
  `network` (`methods`), `scripts`, `resources`, `frames` or `workers` with
  `inspect_analysis_view` view `{"kind":"web-page","collection":...}`.
  The `scripts` rows contain metadata and omit source text. When
  `source.included` is true, pass the row's `script_key` with
  `kind: "web-page"` and `collection: "script-source"` on the same capture.
  Read `items[0].text` and continue at `coverage.next_offset` until it is
  `null`. Source offsets and limits count UTF-16 code units.
  To compare a summarized capture, pass
  `{"kind":"retained-evidence","evidence_id":...}` in `compare_web_captures`
  instead of resending it; either the summary's or the complete record's ID
  works.
- `analyze_web_bundle` / `rea analyze-web-bundle` parses page script artifacts without execution and derives chunk edges, route and endpoint candidates, vendor fingerprints, static WebMCP declarations, and optionally source-map/original-source evidence. Its analysis and completeness cover page scripts only. Worker target selection belongs to `inspect_web_page`; worker source and runtime evidence can be inspected and exported but is not included in static bundle analysis.
  When looking for request URLs, check both `normalized_result.observations.endpoints`
  and `normalized_result.inferences`. For example, in an uncalled function
  with a `client` parameter, `fetch("/native")` puts `/native` in the first
  list. `client.get("/candidate")` contributes a low-confidence
  `endpoint_candidate` to the second because the receiver is unverified.
  A project-specific call such as `client.customRequest("/wrapper")` can
  leave both lists without that path. Neither list establishes which requests
  the page sent.
  Sources reported as JavaScript use JavaScript grammar even when the script
  has no URL or its URL ends in a different source extension.
  A `worker_import` chunk edge records a literal argument to an ambient
  `importScripts()` call. The edge describes recovered source syntax. Whether
  the call ran in a classic worker remains a runtime question.
  A chunk edge `specifier` keeps the written text without URL username/password
  userinfo. When the userinfo cannot be cut from the written text, an absolute
  URL is recorded in its parsed form and any other edge is omitted.
- `observe_web_session` / `rea observe-web-session` arms an observation window of the requested duration for an external user action and records ordered reload, SPA navigation, redirect, failure, lifecycle, and target-termination metadata.
- `discover_webmcp_tools` / `rea discover-webmcp-tools` uses the experimental CDP WebMCP domain to return observed in-scope registrations and their complete observed `input_schema` declaration and canonical `input_schema_sha256` digest inline. Declarations are untrusted JSON data, including declared types, required fields, enums, examples and reference URLs. REA does not resolve schema references. An omitted optional `inputSchema` is a valid parameterless registration, represented by null schema and digest. Registrations with the same name and URL in distinct observed frames retain separate identities. `tool_key` includes the observed frame ID; it is not a stable identity across navigation or browser sessions. Same-frame registration updates replace that owner only, and removal leaves other owners intact. Declared `readOnly`, `untrustedContent`, `consequential`, and `autosubmit` annotation hints are reported per registration: `true`/`false` are declared values, `null` means the declaration did not provide the hint in that capture, and a missing `consequential` key means the observed annotation was invalid, so the hint was not recorded. Consult discovery completeness and exclusions to distinguish these cases. Malformed annotation values or registration stacks retain the registration with incomplete coverage and an `invalid_protocol_value` exclusion. Other malformed protocol payloads can fail discovery explicitly. REA never exposes `WebMCP.invokeTool`.

- `compare_web_captures` / `rea compare-web-captures` compares passive captures or exact-step-aligned browser scenarios. Scenario results commit reproducible literal normalization and expose alignment failures plus artifact-level action, screenshot, DOM, accessibility, URL, history, storage, and event differences. Missing or truncated evidence is never treated as equivalence. A passive-capture dimension that changed under incomplete coverage keeps a non-null `reason`, and its `total_changes` is a lower bound rather than an exact total.

For a compact route query, select `detail: "summary"` and a
`view: {kind: "javascript-routes", collection: "routes", limit: 20}`. The
shared [route inventory](../../javascript-route-inventory.md) preserves source IDs,
precise locations, partial coverage, and the complete parent Evidence for
subsequent filtered pages. Static candidates never establish complete application
coverage or reachability.

For `analyze_web_bundle`, each `webmcp_declarations` entry's
`schema_property_names` is a source-derived projection of statically known own
property keys, not schema validation. `schema_property_names_coverage` reports
how complete that projection is: `complete` means a literal properties object
was fully enumerated (including an empty literal); `partial` means a literal
object was available but some computed or spread membership was unresolved,
and the name array retains keys that were known; `unknown` means the schema or
properties owner could not be enumerated as an object literal, including
explicit non-object values; `not_present` means no effective schema or own
`properties` member was present after the `inputSchema ?? input_schema` alias
selection. `not_present` describes this projection only: it does not validate a
schema or rule out properties expressed through other schema constructs. Read
the coverage field rather than inferring completeness from the array.

Passive DOM comparison checks complete node inventories and complete frame
parent/child structure independently. Node value lengths are comparable only
when both nonempty snapshots declare the same `node_value_length_unit`.
Different units leave length comparison unknown; independent node
or frame structural differences can still prove change. Empty inventories have
no value lengths to compare. Frame IDs and sibling enumeration order
are capture-local and do not establish a change; duplicate IDs, missing parents,
and cyclic ancestry remain unknown. A complete frame difference can still prove
change when DOM nodes are incomplete, and vice versa. Partial DOM or metadata
collection digests do not prove modification: a missing node or link can result
from a protocol omission. Rejected DOM facts also mark derived URL and agent-hint
metadata incomplete, while valid facts from other nodes and documents remain
available in the capture.

Page network and console coverage starts independently at the first observed
event from that domain or its successful enable acknowledgment. The capture's
lifecycle start is earlier and does not establish domain readiness. Events
received before the enable reply remain part of the observation.

Worker coverage is attach-limited. With a browser-level CDP connection,
`inspect_web_page` collects requests, console events and scripts from worker
sessions in scope. `attached` in the target inventory can refer to any debugging
client. Missing ownership metadata is recorded as `unattributed_target`, and
a proven foreign owner as `out_of_target_scope`. See [Worker observations](#worker-observations)
for ownership, explicit selection and direct page transport coverage.

Passive comparison keeps lookup identity, cross-capture correspondence, content
evidence, and inventory coverage separate:

| Observation                                                                                      | Comparison outcome                                                                      |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| Renamed WebMCP tool keys/frame IDs with one matching name, owner origin, and frame URL           | Compare the registration content; local IDs do not prove change                         |
| Duplicate WebMCP owners with the same name, origin, and frame URL                                | Unknown correspondence; complete group count differences still prove change             |
| Matching script inventory keys with retained source digests                                      | Compare the retained SHA-256 values even without a producer hash                        |
| One corresponding script source is unavailable, or neither source nor producer hash is available | Source equality remains unknown; inventory changes and other proven differences survive |
| A partial HTTP response group is a subset of the complete peer                                   | Unknown; omitted repeated responses can explain the difference                          |
| An observed HTTP response fingerprint is absent from the complete peer group                     | Changed; omissions cannot explain that retained response                                |
| A WebSocket connection or frame inventory is incomplete                                          | Do not align retained payloads by position                                              |

To compare two complete `inspect-web-page --detail complete --json`
replies offline, wrap each normalized result in an `inspection` field.
Unlike a browser scenario, a bare page inspection returns `invalid_request`
with a `missing_argument` issue for each side's `inspection` field.

```sh
jq -e '{inspection: .normalized_result}' before.json > before-page.json &&
  jq -e '{inspection: .normalized_result}' after.json > after-page.json &&
  rea compare-web-captures before-page.json after-page.json --json
```

If the same script declares a map on another origin and only one
inspection allows that origin, check `inspection.completeness.excluded`
for `section: "source_maps"` and `reason: "disallowed_origin"`. The
`source_map_url: null` on that side does not establish that the declaration
was removed. With no other script differences, the comparison can report
`status: "unknown"` and `total_changes: 0` in
`normalized_result.dimensions.scripts`.

Storage fingerprints decode supported CDP primitive/JSON values before hashing.
Debugger descriptions, previews, and remote references do not represent storage
content. Actual JSON properties with those names remain content. Reference-only
objects, unsupported values, and opaque or unreadable cookie partition
identities remain incomplete. Previously exported fingerprints are not
recomputed; recapture both sides when comparing captures produced across this
decoder change.
IndexedDB schema fingerprints carry `projection_version: 2` and include the
observed database version and object-store definitions. A missing, malformed, or
imprecise version leaves the schema fingerprint incomplete while retaining
observed store facts.

Script comparison groups observations by reported URL and compares unordered
content samples. Producer inventory keys include optional metadata, so a changed
key cannot by itself prove script removal or addition. Missing module, length,
language or source-hash facts remain unknown; shared known values and complete
retained source digests can still prove a group change. Partial inventories use
the same omission rule as repeated HTTP samples. WebMCP dropped-tool counts also
prevent equality, and two incomplete owner inventories cannot prove tool
correspondence merely from their different retained registrations.

- `capture_web_screenshot` / `rea capture-web-screenshot` returns a content-addressed visible-viewport PNG.
- `compare_web_screenshots` / `rea compare-web-screenshots` performs bounded local PNG pixel comparison without OCR or external services. A `different` result also lists where pixels changed; see [Changed regions](#changed-regions).
- The CLI comparison commands accept captures and screenshot artifacts as
  inline JSON or JSON file paths. Use files for screenshot artifacts and
  scenario captures, whose embedded PNG bytes can exceed the host's
  command-line length limit.
- Only recorded browser scenarios accept a normalization policy as inline
  JSON or a file path. When reusing a scenario comparison script for passive
  page inspections, remove `--normalization-json` entirely. Even
  `--normalization-json '{"rules":[]}'` returns `invalid_request` with
  `details.issues[0].path` set to `["normalizationJson"]` for a valid page
  pair. In MCP, omit `normalization` when sending `before` and `after`.
  Supply it only with `before_scenario` and `after_scenario`.
- Every surface has equivalent CLI and MCP contracts and returns Evidence provenance.
- For MCP tools that accept `detail`, omitting it can return a retained summary with `delivery` metadata when the complete Evidence exceeds the [agent result budget](../../reference/limits-and-recovery.md#agent-result-budget). Request `detail: "complete"` for inline Evidence with its ID. Selected summary views return a projection and retain the complete parent Evidence. Export session Evidence with `export_evidence_bundle`.

Target discovery returns the complete eligible target array in one result.
Browser pages must have a supported HTTP(S) URL that matches any requested
exact-origin filter, or a `file:` URL that names a path in `allowed_file_paths`
(see [Local file pages](#local-file-pages)), and a validated CDP transport.
Otherwise allowed pages without a validated transport are excluded and reported
in the result limitations.

## Changed regions

A `different` screenshot comparison includes `changed_regions`. The image is
split into square cells of `region_cell_pixels` (default 16). Cells holding a
changed pixel that touch, including diagonally, form one region. Each region
reports the exact bounding box of its changed pixels (`x`, `y`, `width`,
`height`, from the top left) and its `changed_pixels`. Glyphs of one changed
line of text usually form one region; smaller cells split nearby changes
apart, larger cells join them.

Regions are sorted by box area, largest first. `total` counts all detected
regions, including those returned in `items`. Only `omitted` counts the
regions left out by `max_regions` (default 32). For example, with three
regions and `max_regions: 1`, the result reports `total: 3`, `omitted: 2`
and the largest region in `items`. Raise `max_regions` (CLI `--max-regions`)
to see more regions without changing how pixels are grouped.

For a `different` result, `include_diff_image: true` adds `diff_image`, a
content-addressed PNG of the same size with changed pixels in red and unchanged
pixels as light grey from
the later frame's luminance. Reconstruction verification replays the metrics
and regions but not the diff image bytes, which can differ between zlib
versions.

If `--include-diff-image` produces no PNG, compare `maximum_channel_delta`
with `channel_threshold`. For example, changing only the red channel of a
20 × 20 square from 100 to 102 gives a maximum delta of 2. With
`--channel-threshold 2`, the result is `identical` and omits both
`diff_image` and `changed_regions`. Lowering the threshold to 1 counts
all 400 pixels and returns the requested image.

```json
{
  "status": "different",
  "changed_pixels": 15,
  "changed_regions": {
    "cell_pixels": 16,
    "total": 1,
    "omitted": 0,
    "items": [
      { "x": 20, "y": 10, "width": 5, "height": 3, "changed_pixels": 15 }
    ]
  }
}
```

## Screenshot comparison memory budget

### Locating changes and comparing selected regions

`compare_web_screenshots` returns `changed_bounds`, the smallest rectangle
containing pixels whose RGBA channel delta exceeds `channel_threshold`.
Coordinates are integer PNG pixels from the top-left, not CSS pixels; rectangles
use `{x, y, width, height}` with exclusive right/bottom edges.

If you saved two `rea capture-web-screenshot --json` replies as `before.json`
and `after.json`, extract each PNG artifact first. Passing the complete
Evidence records to `compare-web-screenshots` returns `invalid_request`.
For example, with `jq`:

```bash
jq -e '.normalized_result.artifact' before.json > before-artifact.json &&
  jq -e '.normalized_result.artifact' after.json > after-artifact.json &&
  rea compare-web-screenshots before-artifact.json after-artifact.json \
    --regions '[{"x":40,"y":80,"width":240,"height":160}]' \
    --channel-threshold 2 --json
```

`--regions` accepts an inline JSON array or file path. MCP accepts the same
array as `regions`.

- Whole-image metrics remain available. When requested, `region_diffs` echoes
  each region in order with its status, pixel counts, ratio, channel deltas and
  bounds. Ratios use the region's area; bounds use whole-image coordinates.
  Overlaps and duplicates are independent, so their counts must not be summed.
- Omitted regions produce no `region_diffs`; an empty selection produces `[]`.
  Historical Evidence without either spatial field remains readable, preserving
  missing fields. Requests and artifact digests remain in Evidence parameters.
- `identical` has null bounds, though raw channel deltas can be nonzero below
  the threshold. Mean deltas include all RGBA channels of all compared pixels.
- Regions must have nonnegative integer origins and positive integer sizes and
  fit entirely within both PNGs. Invalid requests fail before inflation; there
  is no implicit clipping or resizing. Dimension mismatch returns null bounds
  and, when regions were requested, null `region_diffs`: comparison is unknown.

Bounds may enclose unchanged pixels between separate changes. They locate pixel
changes, not DOM elements or CSS causes. Use matching viewport, device scale,
fonts and page state; verify interactions separately from screenshot equality.

Also check the page scale before attributing a difference to a layout
change. In a `capture-web-screenshot` result, `normalized_result.viewport`
gives the PNG dimensions. Two 400 × 300 captures can show different
amounts of the same page. For example, at device scale 1, increasing
Chromium's page scale from 1 to 2 can shrink the visual viewport from
400 × 300 to 200 × 150 CSS pixels while both PNGs remain 400 × 300.
A 20 × 20 CSS pixel square at (100, 100) then occupies 40 × 40 image
pixels at (200, 200). A comparison region around the original square
will miss its new position.

Both images are decoded once; comparisons cover the full image and each
selected region without cropped buffers. Region input and result records use
a conservative representation estimate within the same working-memory budget as
the PNG buffers. For equal-sized images, `max_region_pixel_visits`
(default 67,108,864) limits additional selected-region comparisons; overlapping
regions count independently. Set `--max-region-pixel-visits` on the CLI or
`max_region_pixel_visits` in MCP to raise or lower this per-call work budget.
The full-image comparison and memory admission remain independent. Selections
are never silently truncated; a work refusal reports the effective budget,
required visits and the option to change on the next call.

Run `npm run verify:browser:screenshot-regions` with an absolute
`REA_BROWSER_EXECUTABLE`. The owned Chromium fixture checks layout, text, color,
missing elements, local repair, unchanged regions and click/keyboard transitions
through public CLI/MCP comparisons at desktop/mobile sizes and device scale 2.

### Decoder admission

`compare_web_screenshots` compares static, non-interlaced 8-bit grayscale
and RGB PNGs with or without an alpha channel. Each grayscale sample
supplies all three RGB components, so a grayscale image can be compared
directly with its RGB equivalent. The comparison preserves alpha and
honors a `tRNS` color key on images without an alpha channel.

An animated PNG (APNG)
can have a default image that never appears in the animation. The comparison
returns an unsupported-target error for APNG. Export the frame you want
to compare as a static PNG.

`compare_web_screenshots` admits both PNGs against an estimated working-memory
budget before inflating either image. The default is 256 MiB. Long pages at
device scale 2 can need more: two 2880 × 14000 captures need about 540 MiB. Set
`max_working_memory_bytes` (CLI `--max-working-memory-bytes`) up to 2 GiB for
such a pair. The refusal reports the estimated bytes. Above 2 GiB, capture
smaller screenshots or compare fewer regions. This is a processing
buffer budget for this operation, not a PNG dimension limit, CDP transport
limit, or process RSS guarantee. Header-valid dimensions that exceed the
budget return `resource_constraint` with `details.resource: "memory"` and the
estimated and maximum working-set bytes. Invalid PNG structure remains
malformed input; encodings outside supported pixel-comparison coverage remain
unsupported-target errors.

The estimate counts both decoded PNG inputs. The decoder reads a single
IDAT chunk directly from its input buffer. For split IDAT chunks, the
estimate includes an extra buffer to join the data before inflation.

The estimate rounds zlib's retained output up to whole 16 KiB chunks. It
also counts the combined inflate result while the chunks are still live,
one possible extra chunk before zlib checks `maxOutputLength`, and any
separate RGBA buffers.
Grayscale, grayscale with alpha and RGB expand into separate RGBA frames.
The first RGBA frame uses exactly
four bytes per pixel while the second image is decoded. Temporary scanlines
are reconstructed in the inflated buffer, including the second RGBA frame.
When both images have the same size, the estimate also reserves 25 bytes per
grid cell, including traversal buffers, and 256 bytes per allowed output
region (`max_regions`). Requesting a diff image adds eight times its raw RGB
scanline bytes plus 65,536 bytes for rows, encoding copies, base64 text and
scratch space.
Admission uses checked integer arithmetic before image-sized allocation.
Caller-owned JSON/base64 strings, input parsing and validation, transport
buffers, garbage-collector behavior, and other runtime memory are outside this
estimate; the budget does not promise a bound on total process memory.

## Local file pages

`list_browser_targets` and `capture_web_screenshot` exclude `file:` pages
(`excluded.unsupported_url`) unless the caller names each file in
`allowed_file_paths` (`--allowed-file-paths`). A path must be absolute and
normalized, and it matches a page only when the page URL names that exact file;
the URL's query and fragment do not matter, and a URL with a host, such as
`file://server/share/page.html`, never matches. Allowed file pages report the
origin `file://`. HTTP(S) pages keep their own `allowed_origins` scope beside
them.

```bash
rea list-browser-targets http://127.0.0.1:9222 \
  --allowed-file-paths /Users/me/site/index.html --json
rea capture-web-screenshot http://127.0.0.1:9222 TARGET_ID \
  --allowed-file-paths /Users/me/site/index.html --json
```

The first command can also list unrelated HTTP(S) pages, including their
titles and URLs. `--allowed-file-paths` only controls admission of file
pages. To narrow the HTTP(S) results as well, supply both filters:

```bash
rea list-browser-targets http://127.0.0.1:9222 \
  --allowed-file-paths /Users/me/site/index.html \
  --allowed-origins http://127.0.0.1:3000 --json
```

With those two pages open, another file contributes to
`excluded.unsupported_url` and a page on port 3001 contributes to
`excluded.disallowed_origin`.

A capture of a file page records `document_file` with the path, SHA-256 and
size of the companion file in REA's local filesystem, read after the capture.
The browser may use a different filesystem, even through a loopback CDP
endpoint. This digest does not prove which bytes the browser loaded.
A change to the file between page load and hashing is not detected. A file REA cannot read, or a path that is
not a regular file such as a named pipe, leaves the digest `null` with a
limitation; REA does not wait on a pipe. A file that grows, shrinks or is
replaced while it is hashed also leaves the digest `null`. If closing the file
fails after hashing, the digest is kept, a limitation says so, and the browser
provider closes the file again when it shuts down. Cancelling while the file is hashed
returns the cancellation with the finished screenshot as its
`partial_observation`. Navigating to a file that was not allowed during
capture is refused like leaving the origin scope. Other browser operations
still exclude `file:` pages.

Electron `file://` pages use a separate provider and target boundary; see [electron-observation.md](../javascript/electron-observation.md).

## Provider authorities

CDP page capture and V8 Inspector observation attach to an already-running
target without launching it, driving actions, or evaluating target code.
Playwright scenarios drive actions and capture step snapshots in either a
provider-owned browser or a caller-selected external browser. Separate providers
preserve these authority and lifecycle differences. They share one exclusion
vocabulary (`BrowserExclusionReason`): every denial reason maps onto it, even
where a wire schema keeps a narrower historical bucket.

Passive page and Inspector capture enable the `Debugger` domain. A target's
`debugger` statement can then pause execution; these observation paths do not
suppress pauses with `Debugger.setSkipAllPauses` or resume the target. Their
lack of explicit pause commands does not guarantee uninterrupted execution.

CDP attachment is not a guarantee that the browser preserves all state.
Chromium can clear another client's `navigator.platform` emulation when REA's
page session disconnects, even if that session sent no emulation commands.
This affects page inspection, bundle capture, session observation, screenshots,
WebMCP discovery, and Electron page inspection; target listing alone does not
attach a page session. REA cannot read the other client's complete
user-agent/client-hint configuration and does not replay guessed settings.
Use a disposable browser when preserving externally configured emulation is
required, or have the owning client reapply its complete configuration afterward.
See [the reproduction and Chromium ownership limitation](https://github.com/morluto/rea/issues/4089).

Existing static application Evidence and passive web/Electron captures can be
combined later through
[JavaScript static/runtime reconciliation](../javascript/javascript-runtime-reconciliation.md).

## Start a browser

Start a separate browser profile with an explicit debugging port. The exact executable name varies by platform and installation:

```bash
google-chrome \
  --remote-debugging-port=9222 \
  --user-data-dir=/tmp/rea-browser-profile \
  http://127.0.0.1:3000
```

REA does not launch, own, or terminate this browser. Use a dedicated profile and stop it yourself when the investigation is complete. Do not expose the debugging port on a non-loopback interface.

Other Chromium-family browsers, such as Chromium or Brave, work the same way
with the same two flags. On macOS, run the executable inside the application
bundle, for example
`"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"` or
`"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"`. Fedora installs
Chromium as `chromium-browser`.

REA attaches through the browser's HTTP discovery endpoint on a loopback port,
or, for some passive tools, through a
[browser socket](#browsers-without-http-discovery). Connection failures report
`endpoint_unreachable`; a reachable HTTP service that returns a non-200 or
non-JSON discovery response reports `invalid_endpoint_response`.

In a minimal Linux container, headed Chromium under Xvfb can keep running while
its DevTools port never opens. Install the GLES, EGL, and Mesa DRI libraries
(on Fedora: `libglvnd-gles`, `mesa-libEGL`, and `mesa-dri-drivers`), then
restart the browser.

On Linux, a reachable but locked desktop keyring can stall Chrome before its
first navigation. For a dedicated investigation profile, add
`--password-store=basic` to bypass that keyring. Empty or placeholder frame URLs
then describe an unloaded page; REA continues to require an allowed, committed
URL. See [the startup investigation](https://github.com/morluto/rea/issues/1384#issuecomment-6093781686).

### Browsers without HTTP discovery

Some browsers expose a loopback browser WebSocket but no `/json/version` or
`/json/list`. Chrome 144 and later can enable remote debugging on a running
browser from `chrome://inspect/#remote-debugging`; this mode is reported to
serve only the browser socket. Since Chrome 136, `--remote-debugging-port` is
ignored for the default profile, so this is the remaining way to inspect a page
in an existing profile.

For such a browser, pass the browser socket instead of the HTTP endpoint:

```bash
rea list-browser-targets "ws://127.0.0.1:9222/devtools/browser/<id>"
```

Chrome writes the port and the `/devtools/browser/<id>` path to the
`DevToolsActivePort` file in its user data directory. REA does not read that
file for you.

- `list_browser_targets`, `inspect_web_page`, `analyze_web_bundle`,
  `observe_web_session`, `discover_webmcp_tools`, `capture_web_screenshot`,
  `observe_web_execution`, `inspect_web_event_listeners`,
  `list_electron_targets`, `inspect_electron_page`, and
  `capture_browser_scenario` connect mode accept a browser socket.
- Website runtime attribution, Electron tools, and scenario connect mode open
  their own browser sockets for each call and close them when the call ends, so
  Chrome may ask you to approve each call.
- An admitted browser socket is retained by the active browser provider across
  calls to the same normalized browser WebSocket URL, and concurrent cold-start
  calls share one handshake so MCP sessions do not re-open the browser socket on
  every step. Scheme case, uncompressed IPv6 loopback spellings, and leading
  port zeros normalize to one reuse key, while `127.0.0.1`, `[::1]`, and
  distinct `/devtools/browser/<id>` paths remain separate sockets. Each target
  operation detaches its flattened target session when finished: unconfirmed
  target attach or detach cleanup closes the shared browser socket for session
  containment, whereas a caller's own discovery deadline or cancellation
  releases only its lease when transport state remains clean. Provider shutdown
  closes the retained browser socket. One-shot CLI invocations close their
  provider on exit, so Chrome may still ask you to approve each separate CLI
  connection. Discovery (`Browser.getVersion`, `Target.getTargets`) defaults to
  a 10-second deadline and can be adjusted per call with `discovery_timeout_ms`
  (`--discovery-timeout-ms` on the CLI).
- The browser identifier controls access to the socket. Evidence records the
  endpoint as `ws://127.0.0.1:9222/devtools/browser/[REDACTED]`.
- `browser.revision` is the socket's `Browser.getVersion` value, such as
  `@e533e98…`. HTTP discovery reports `WebKit-Version`, such as
  `537.36 (@e533e98…)`.
- `Target.getTargets` reports whether each target is attached. Chrome's
  `/json/list` can omit it, so HTTP discovery may report `attached` as `null`.
- An existing profile can hold many unrelated pages. Target listing returns
  each eligible page's URL and title, so pass `--allowed-origins` to list only
  the origins you are investigating.

A browser driven only through `--remote-debugging-pipe` or a vendor's private
automation channel has neither endpoint, and REA cannot attach to it. To
inspect such a page, reproduce it in a Chromium-family browser started with
`--remote-debugging-port`.

## Request boundary

CDP connections enforce the shared 64 MiB limit per WebSocket message. A larger
reply, including a valid reply from Chrome, fails with `payload_limit`. The limit
counts message bytes before JSON parsing; it does not bound the memory used by
decoded strings or JSON objects.

Discovery supplies a literal loopback CDP endpoint and returns all eligible
page targets unless an exact HTTP(S) origin filter narrows the result. Follow-up
inspection requests select one target; their default scope is its current origin.
The endpoint is either `http://127.0.0.1:PORT` or a
[browser socket](#browsers-without-http-discovery),
`ws://127.0.0.1:PORT/devtools/browser/ID`; `[::1]` may replace `127.0.0.1`.
`localhost`, private-LAN addresses, HTTPS and `wss:` endpoints, credentials,
queries, fragments, implicit ports, and any other path are not valid CDP
endpoints. Origin filters contain only scheme,
host, and port; paths, credentials, queries, fragments, and wildcards are not
valid origins.

## CLI workflow

Pass the endpoint and selected target for each call. An origin filter is
optional and narrows the target set.

```bash
rea list-browser-targets http://127.0.0.1:9222 --json
rea inspect-web-page http://127.0.0.1:9222 TARGET_ID \
  --observation-ms 1000 \
  --json
```

Passive observation honors the requested duration using cancellable waits within
the runtime's timer range. Long windows stay pending across successive waits;
caller cancellation, target termination or leaving the allowed origins ends
collection early. `window_elapsed` identifies completion of the requested wait.

Static bundle analysis and a user-driven observation window are separate operations:

```bash
rea analyze-web-bundle http://127.0.0.1:9222 TARGET_ID \
  --json
rea observe-web-session http://127.0.0.1:9222 TARGET_ID \
  --observation-ms 10000 --json
rea discover-webmcp-tools http://127.0.0.1:9222 TARGET_ID \
  --json
```

The `observe-web-session` CLI writes JSON progress lines to stderr, leaving
stdout for the final Evidence or failure. Wait for `rea_progress` with
`phase: "browser_observation"`, `completed: 1` and `total: 2` before performing
the external action. After the window ends successfully, `completed: 2` and
`terminal: true` report its end. Failed preparation does not announce arming;
a failed or cancelled observation does not fabricate a successful end event.
MCP exposes the same provider progress through its progress notifications.
If navigation leaves the selected scope, or the target detaches or terminates
during preparation, the ended window can be reported without an armed event.
Only the explicit armed event invites the caller to perform its action.

### WebMCP discovery prerequisites

`discover_webmcp_tools` reports only what the attached browser's experimental
`WebMCP` CDP domain exposes. When a browser rejects the unknown domain, the
result reports `status: "unavailable"`. Whether a page can register tools at
all depends on several conditions that are not interchangeable:

- A site's own origin-trial token can enable the API for that origin
  **provided the trial is still active, the browser version and platform
  support it, and user settings permit it** — token presence alone is not a
  guarantee. The trial is announced for Chrome 149 and later.
- The `WebMCPTesting` feature — `--enable-features=WebMCPTesting` at launch, or
  `chrome://flags/#enable-webmcp-testing` in a normal profile — enables the
  API page-side for that browser instance, independent of per-site tokens.
  In one pilot run, a site whose registration code was present but whose
  served token was scoped for third-party use registered 0 tools under a
  default launch and 4 under the flag; that the token did not enroll the
  first-party document is consistent with this but is an inference, not a
  measured Chrome behavior.

In Chrome 154 specifically (one tested version), `WebMCP.enable` answered
under a default launch — the debug domain was not flag-gated in that run.
Other versions may differ, so an unattributed zero-tool result should be
read as registration state only after domain availability is confirmed.

Discovery is attach-only: the command needs a reachable loopback CDP endpoint
and a target ID from `list_browser_targets`, and it never navigates, reloads,
or evaluates the page. Observe the page in the state you want to measure;
registered tools reflect what the protocol delivered. If an in-scope subframe
already exists when discovery attaches, `webmcp_tools` remains attach-limited:
Chromium replay may omit its older registrations. Later live registrations
retain their frame ownership but do not establish recovery of those missing
descriptors. REA does not reload, evaluate, or invoke tools to fill that gap.

Passive page inspection observes one CDP page session. Chromium can put child
iframes in separate processes and omit their documents from that session's frame
tree, DOM, accessibility tree, scripts and resources. REA checks the browser target
inventory and marks those sections and their derived metadata/source maps
attach-limited when it finds an unobserved child-frame target. Missing target
inventory or unattributed iframe targets also leave that coverage unknown. The
capture retains its observed facts and explains the gap; capture comparison
cannot report those incomplete dimensions as unchanged. REA does not attach to
the child targets to fill the gap. Electron page inspection applies the same
rule to its frame, DOM, script and resource sections. WebMCP discovery also
leaves tool-registration coverage attach-limited for these omitted child targets.

Accessibility names/descriptions, console primitive text, JSON body shapes, WebSocket shapes, script content, storage key names, and Cache Storage entry metadata are selected independently:

```bash
rea inspect-web-page http://127.0.0.1:9222 TARGET_ID \
  --include-accessibility-text \
  --include-console-text \
  --include-json-body-shapes \
  --include-websocket-shapes \
  --include-script-sources \
  --include-storage-keys --include-storage-fingerprints \
  --include-cache-storage-entries \
  --json
```

Accessibility text, script content, query values, and explicitly requested primitive console text may contain application secrets and become part of the returned Evidence. URL username/password credentials are removed; ordinary query values, fragments, and parameter order remain intact. JSON and WebSocket captures retain complete paths, types, and counts, never values or examples. Storage values remain redacted even when key-name capture is requested. `--include-storage-fingerprints` requests SHA-256 identity/value fingerprints, which support comparison only when cookies, DOM storage, IndexedDB, and Cache Storage were all captured completely. `--include-cache-storage-entries` lists each cached request URL and method, the response status, status text, response type, and response time (seconds since the Unix epoch, as the provider reports it), and the request and response header names; header values are not retained, except that Content-Type supplies the media-type essence. This inventory does not fetch cached bodies; separately selecting storage fingerprints still permits the fingerprint walk to fetch them. `storage.cache_entries` is an empty list when the inventory is not approved; a capture without the list is refused as malformed.

Screenshot capture returns the complete visible viewport as an inline image artifact:

```bash
rea capture-web-screenshot http://127.0.0.1:9222 TARGET_ID \
  --json
```

## MCP input

```json
{
  "cdp_endpoint": "http://127.0.0.1:9222",
  "target_id": "TARGET_ID_FROM_LIST_BROWSER_TARGETS"
}
```

The omitted observation window and capture options use conservative defaults.
Set an option only when the investigation needs that additional content.
Collection budgets can omit records. Check the omission fields for the capture you requested. Per-value validation, the selected observation
window, and CDP protocol limits still apply; any incomplete or truncated values
are reported in the result.

Call `list_browser_targets` first because target IDs are browser-instance-specific. REA rechecks the selected target's current type and origin immediately before attaching. Without an origin filter, discovery lists all eligible pages; an individual capture defaults to the selected page's current origin.

REA establishes a main-frame origin boundary before enabling Runtime, Debugger, or Network observation, rechecks it before document capture, and validates it again afterward. If the main frame navigates during final capture, REA discards the mixed result and returns `target_changed`.
An observed navigation also takes precedence over failures from stale
document reads, such as a script ID invalidated by reload; cancellation remains
cancellation. Retry after navigation settles, or refresh target discovery if
the selected page was replaced. Origin-scope refusals from page inspection,
runtime observation, screenshots, and WebMCP discovery explain the permitted
HTTP(S) origin scope and direct the caller to select a permitted document or
explicitly revise `allowed_origins`. Page capture also preserves an observed
main-frame scope violation when a later document read fails. An unresolved
initial main frame does not establish an origin violation; its bounded startup
retries retain a distinct refusal.

Screenshot capture requires a valid main-frame identity. Malformed identity
produces a protocol failure; a readable child frame cannot substitute for the
main frame.

The web-session timeline uses CDP monotonic seconds where the event producer
provides a comparable timestamp; absent or invalid timestamps are `null` rather
than a synthetic zero. After enabling the Page domain, REA buffers timeline
events through preparation and clock sampling. Timestamped rows describe
events after the sampled boundary; earlier requests can still identify a
document load failure that occurs inside the window. A buffered event without a
comparable timestamp may remain as contextual evidence with `timestamp: null`,
accompanied by a limitation stating that it does not establish activity in the
selected window. Main-frame scope enforcement still applies to contextual
navigation events. Commit details include the browser-reported navigation kind,
such as `backforwardcacherestore`. A missing kind remains unknown.

Network redirect events retain their paired prior-hop response context when the
timestamped next-request event falls inside the window. Every redirect row, and only a redirect row, has a
`redirect_response` that contains the prior response `url`, CDP-reported `status`,
and `scope`. The URL has transport credentials removed; URL and status are
withheld unless its origin is approved. Missing or malformed response URLs have
null scope and add `invalid_protocol_value` timeline coverage; a valid URL with an
unsupported protocol has `unsupported` scope. Outside-policy and unsupported
responses mark the timeline as policy-filtered with `disallowed_origin` or
`unsupported_url`. Missing status remains null rather than zero. A supplied
non-numeric status is also null and records `invalid_protocol_value` coverage;
the other valid response facts remain available. A redirect row without this
field is malformed and refused; recreate such observations with the current
release. Response
headers and bodies are discarded. The row timestamp belongs to the next request,
not an exact prior response time. The pre-arm timeline buffer is bounded
by original CDP message bytes. If clock sampling completes after that budget is
exhausted, the operation returns `payload_limit` instead of a partial window.
Cancellation and clock-request failures retain their own outcomes. Session
`load_failed` rows require a previously observed main-frame `Document` request;
subresources, child-frame requests and failures without admitted request ownership
are excluded. Redirects reuse their request identity, and completed/failed requests
release it. Active request identity metadata uses the existing 8 MiB retained-event
allowance as its own counter; exhaustion fails the observation explicitly
instead of guessing scope. Armed timeline rows keep a separate counter.
Each row counts its retained strings plus a fixed overhead for its numbers.
That counter defaults to the same 8 MiB (`browser.timeline_retained_bytes`).
One call can pass `timeline_retained_bytes` (CLI `--timeline-retained-bytes`).
A running REA changes the default for later calls with
`update_analysis_settings`. The range is 1 to `Number.MAX_SAFE_INTEGER`.
A row that does not fit fails the observation with `payload_limit` and
`details.limit`, and does not return a shorter timeline.
`details.reported_limits.measured_timeline_bytes` counts the retained rows
and the refused row. Later rows in the window are not counted, so the limit
has no `required_value`. Raising the
timeline allowance does not raise the request-identity counter, and the
reverse is also true. Event count has no separate ceiling.

## Data minimization

In `inspect-web-page --detail complete --json`, read
`normalized_result.metadata.responses[].content_length` as the declared
length. Two identical `Content-Length: 4` headers yield `4`. A streamed
response without that header can deliver four bytes and still report
`null`. A declared zero is recorded as `0`. Check `content_encoding`
before comparing the length with the body your application reads. A gzip
response declaring 35 bytes can expand to 2,048 bytes in the browser.

Response metadata parses repeated CDP header field lines independently. The
Link projection retains their declarations in order. `csp.directives` lists the
directives of every CSP policy in order, across field lines and comma-separated
policies, without recording policy boundaries, so a directive name can repeat
across policies. As in CSP3, a repeated name within one policy is ignored.
Single-valued policy fields combine their lines as one comma-separated value,
as RFC 9110 specifies. Each link keeps its target in `href` and
its relationship context in `context_url` with a separate `context_scope`;
absent `anchor` uses the response URL, while a relative `anchor` resolves
against that URL. Anchored links remain in the projection, but a `link_rel`
agent hint is emitted only when the resolved context matches the response URL
before userinfo credentials are removed. Following [RFC 8288](https://www.rfc-editor.org/rfc/rfc8288.html),
the `rel`, `anchor`, and `type` parameters use their first occurrence, and
quoted-pair escapes are decoded as specified by [RFC 9110 §5.6.4](https://www.rfc-editor.org/rfc/rfc9110.html#section-5.6.4).
Commas
inside URI targets or quoted parameters remain part of those values.
Well-known-resource hints require an exact supported pathname; path case is
preserved because a case variant may identify a different HTTP resource.
COOP and COEP projections retain the exact declared token after validating the
complete Structured Field Item, including parameters such as `report-to`.
These are declarations, not an assessment of the document's effective policy;
absent, malformed or non-token items project as `null`.

Console entries, WebSocket frame summaries, and selected request/response JSON
shape outputs share one 8 MiB retained-observation allowance per capture. Shape
inference admits expanded path bytes before allocating those paths, including
escaped and Unicode property names. Replacing or removing a request's shapes
refunds their retained charges. A refused body shape preserves network metadata
and any captured peer shape with `resource_budget_exhausted` coverage; a refused
WebSocket frame is counted as dropped rather than reclassified as non-JSON text.
The allowance has no runtime override. Protocol messages and JSON input parsing
remain subject to their separate transport admission; this output allowance does
not bound the whole process heap.

REA retains local observation data and removes only URL userinfo credentials, explicitly declared scenario secrets, and values from structured credential/storage fields:

- URL observations preserve the complete local URL, including query values, fragments, duplicate parameters, and their order. Only username/password userinfo is removed; malformed original URL strings remain available with `origin: null`.
- DOM snapshots retain node types, node names, value lengths, and attribute names, but not text or attribute values. `dom.node_value_length_unit` is `utf16-code-units` for web observations and applies to every node's `node_value_length`; it counts JavaScript string code units, not Unicode code points or UTF-8 bytes. Electron observations declare `utf8-bytes` instead. A snapshot without the unit is malformed; REA does not infer a unit or convert stored lengths.
- Supported DOM URL attributes are projected separately as resolved destinations. Empty `action` on HTML or XHTML forms and empty `formaction` on HTML or XHTML submit controls resolve to the document URL; other relative URL attributes resolve against the captured document base.
  In `inspect-web-page --detail complete --json`, check
  `normalized_result.metadata.dom_urls[].destination_scope` when `url` is
  null. A link to another HTTPS origin can be `outside_policy`. If both
  origins are in scope, repeat `--allowed-origins` once for the page origin
  and once for the link origin. The destination can then appear as
  `approved`. A `mailto:` link remains `unsupported` with a null URL.
  For an SVG link, look for `attribute: "href"` even when the DOM lists
  `x:href`. For example, in an XML document an embedded `<svg>` can declare
  `xmlns="http://www.w3.org/2000/svg"` and
  `xmlns:x="http://www.w3.org/1999/xlink"`. Its `<a x:href="/demo">`
  contributes the resolved `/demo` URL. An explicit `href` on that anchor
  takes precedence. In `text/html`, the custom `x:href` spelling produces
  no URL row. The literal `xlink:href` on an SVG anchor still produces one.
- Accessibility structure and reported roles are retained by default, while names and descriptions require `include_accessibility_text: true`. The browser protocol may omit an individual role; that role remains unknown for comparison. Other observed accessibility differences can still establish a change.
- Network observations retain method, status, MIME type, size, type, initiator stack location, and complete URLs with userinfo credentials removed. Redirects reported by CDP are attached as ordered `redirects` on the one request ID (an empty list when the request was not redirected; a request without the list is refused as malformed), with the prior request URL, CDP response URL, method/type, response status/MIME/encoded length, request timestamp, and the next `requestWillBeSent` event timestamp. CDP delivers `redirectResponse` with that next request event, so the latter is an event boundary rather than an exact response timestamp. Redirect response headers and bodies are discarded; hops outside the selected origins are discarded with the request chain. Headers are discarded after an allowlisted projection of length/encoding, structured CSP/Link/policy fields, and untrusted agent hints. Cookies and authorization headers are never retained.
- Request/response bodies are not requested or parsed by default. When selected, only allowed-origin JSON media types are read, converted immediately to complete value-free typed paths, types and observation counts, and discarded. Each path segment is either `{ "kind": "property", "name": "raw property name" }` or `{ "kind": "array-element" }`; array-element types include primitives and nested arrays. Literal `*` properties remain distinct from array elements. `Network.getResponseBody` is never sent unless JSON body shape capture is selected. A JSON-typed request body that CDP reports through `hasPostData` but omits from `postData`, or that cannot be parsed as JSON, makes `json_body_shapes` unavailable. That request's `body_shapes.status` is `partial`, not `included`, when only its response shape was captured. Base64 response bytes must be valid UTF-8 before JSON interpretation; invalid bytes leave the response shape unavailable and preserve any observed request shape and network metadata. Producer-decoded strings and genuine U+FFFD characters retain their reported meaning. Comparison uses body shapes only when both captures selected them, and compares request/response shapes only where both observations provide those facts. Unavailable or truncated selected coverage makes equivalence unknown; observed differences still report changed.
  For normalized passive inputs with complete request inventories on both sides,
  request additions and removals remain observable even when selected body shapes,
  response metadata, or WebSocket coverage are unavailable. HTTP request and
  WebSocket inventory coverage are evaluated separately; complete HTTP coverage
  cannot prove a missing WebSocket connection. A missing request in a limited inventory cannot prove absence; a retained
  request absent from a complete peer can prove a change. This comparison rule does not make live CDP's
  attach-limited inventory complete or establish body-shape equality.
  An unavailable HTTP resource type also leaves request identity incomplete:
  observations with the same method and URL remain possible matches across types,
  and identical unknown types cannot establish complete equality. Ambiguous type
  groups cannot prove membership or content changes either: a missing type may
  redistribute repeated requests between buckets without changing the requests.
  Their comparison remains unknown, while independently identified groups retain
  proven changes. Different methods/URLs and complete empty peer inventories still
  support absence claims.
  Relevant dropped-event counts also limit inventory completeness even when no
  section is listed as truncated: HTTP uses `network_requests`, while WebSocket
  uses `websocket_connections` and `websocket_frames`. Drops in other event kinds
  and the aggregate total do not by themselves limit HTTP inventory. Proven
  modifications remain reportable despite incomplete inventory.
  Repeated HTTP samples retain multiplicity. A partial group that is contained
  in a complete peer cannot prove modification, even when the omitted response
  had different content. A retained sample absent from the complete peer can
  prove modification. Two partial groups cannot establish response
  correspondence from their different retained samples alone.
  WebSocket stream inventories and connection counts likewise require complete
  WebSocket coverage. Retained frame positions are compared only with complete
  connection/frame inventories; matching direction/opcode sequences alone do
  not prove alignment after drops. Redirect resource types use only shared known metadata:
  an omitted type leaves equality unknown rather than proving a modification.
- Console observations with a stack source retain call type, argument types, the CDP `Runtime.Timestamp` in milliseconds since Unix epoch, and source location. An absent or invalid timestamp is `null` and makes `console_events` incomplete; an observed zero remains zero. Argument types are listed by CDP argument position. An absent or non-array argument inventory is `null`, and a malformed argument keeps its position as `unknown`; either makes `console_events` incomplete, while an observed empty inventory remains `[]`. A malformed stack or top stack frame is not replaced by its caller: the console event is excluded, and a request initiator location or WebMCP `registration_source` is `null`; each is reported as `invalid_protocol_value`. Source locations are CDP's zero-based lines and UTF-16 columns. A negative column, which Chrome reports on the first line of some inline scripts, is kept as reported and does not locate a column in the source URL; an invalid line or a non-integer column is `null` (WebMCP `registration_source` is `null`) and is reported as `invalid_protocol_value`. This epoch-millisecond clock is separate from the monotonic-second timestamps in `observe-web-session`. When console text capture is selected, already-delivered primitive values are retained verbatim with their original `argument_index`; objects, getters, and remote properties are never expanded. Text capture is `unavailable` when the argument inventory is unknown.
- WebSocket observations retain direction, opcode, and payload byte length. A missing or malformed CDP opcode is returned as `null`, with opcode-dependent payload byte length and shape also `null`, and marks `websocket_frames` incomplete. Missing or wrong-typed payload data is not treated as empty; its byte length is `null`, and a text payload shape is unknown. Numeric opcode `0` and an observed empty payload remain distinct from missing data. Opcode is nullable in the public inspection schema, so clients must handle unknown protocol values. When shape capture is selected, text messages are classified as text or complete value-free JSON shape; binary bytes, hashes, prefixes, and raw payloads are never retained.
- Storage observations always redact values. Key names, IndexedDB names, and cache names require `include_storage_keys`; stable content fingerprints require the additional `include_storage_fingerprints` selection. The Cache Storage entry inventory is available only on `inspect_web_page` and requires `include_cache_storage_entries` on top of `include_storage_keys`; it retains cached request URLs, header names, and the Content-Type media-type essence without fetching any cached body unless `include_storage_fingerprints` is independently selected. The Content-Type value is read to parse its media-type essence; other header values delivered by CDP are discarded. The inventory has an independent 8 MiB serialized-JSON allowance per capture, including JSON escaping, array separators, and record fields. An entry that cannot fit is omitted with `resource_budget_exhausted`, while earlier entries and later smaller entries remain available; the allowance has no runtime override and no inventory selector. Retrying the same scope cannot guarantee recovery of omitted metadata. A single reply can still be materialized under the separate 64 MiB CDP transport limit; this retention allowance does not bound the whole process heap. Cookie fingerprints cover cookies applicable to the current main-frame URL, including its path, rather than every cookie path on that origin. Other storage remains scoped to the origin. Cache fingerprints hash all decoded response bytes, including bodies above 64 KiB, subject to the [64 MiB per-message CDP limit](#request-boundary). Missing or undecodable cache bodies and partial IndexedDB remote objects make fingerprint coverage incomplete, so identical observations remain `unknown`.
- Unavailable or malformed storage inventories mark `storage_keys` unavailable, even without fingerprints. An unsupported entry command marks `cache_storage_entries` unavailable; a malformed row, a cache reported without an identifier, or a contradictory, changing, or unfulfilled page total marks it unavailable too, while the entries that were read stay in the result. Invalid nullable response metadata is retained as `null` beside known request identity and header names, with `invalid_protocol_value`; absent metadata is `null` without that defect marker. A supplied Content-Type with a missing, non-string, or invalid media-type value likewise retains `content_type: null` with `invalid_protocol_value`; an absent Content-Type does not create a defect. A contradictory or changing cache page total also makes fingerprint coverage incomplete without removing readable fingerprints. Comparisons suppress inferred key additions and removals while preserving modifications proven by complete fingerprints on both sides. Previously exported captures are not retroactively corrected; recapture them to obtain these coverage markers.
- A cache-read server rejection (`-32000`, excluding session-loss errors) preserves earlier entries and allows later caches to be examined; the affected entry inventory reports `provider_unavailable`. A rejected cached-body read preserves its known fingerprint identity with a `null` value digest and incomplete fingerprint coverage. Method unavailability (`-32601`) stops calls to that method across the inventory and fingerprint walks in the current storage capture; a new capture probes again. Retry the capture to inspect current caches. Invalid parameters, session loss, malformed transport, disconnects, and cancellation still fail the capture rather than becoming cache gaps.
- Script metadata is included only when CDP supplies a URL on an allowed origin. Stable keys exclude transient CDP script IDs, and exact transient raw URLs are used only during script/resource reconciliation. URL-less scripts are excluded because their origin cannot be established. When CDP supplies an execution-context association, the accepted script retains its authorized frame ID for later attribution. Script metadata admission bounds retained identity and source-map strings to 8 MiB and 50,000 records. When a source-map URL cannot fit, the script identity remains and source-map coverage reports `resource_budget_exhausted`; rejected script observations are counted without retaining their IDs. Source content is omitted unless explicitly requested and is returned inline as a self-verifying artifact with its SHA-256 digest.

Frames, resources, scripts, events, and workers outside the selected origin scope are excluded. An explicit `allowed_origins` list can include additional origins; excluded target details are counted without being exposed.
Retained workers include validated opener-target and parent-frame IDs when CDP
provides them; these relationships do not expand the exact-origin boundary or
prove static module ownership.
Workers without either relationship are withheld with an `unattributed_target`
exclusion and `workers` in `unavailable_sections`: a same-origin URL does not
establish which page owns a worker. A supplied relationship to another target or
frame remains `out_of_target_scope`. Missing ownership also remains unknown when
the worker URL is empty. A worker whose URL is outside the origin scope, such as
a browser extension's `chrome-extension://` service worker, is excluded for
that URL even without either relationship, because no owner would make it
retainable. Withheld target details are not returned.

## Completeness and limits

The default inspection window is 500 ms; callers choose its duration. The
capture returns in-scope frames, DOM and accessibility nodes, admitted scripts,
resources, workers, storage names, and observed network, console, and WebSocket
events. Full selected text, script sources, and JSON shapes are returned inline.
The result distinguishes
`complete_within_window`, `policy_filtered`, `attach_limited`, and `truncated`
coverage. It reports excluded items and any values omitted or truncated by
validation and resource bounds. Omitted script metadata makes its affected
section explicitly truncated.
Disallowed-origin entries are filtered before retention.

Script metadata and selected source reads use one fixed admitted-script snapshot.
New in-scope script IDs still retained when the final CDP read completes are
counted in `scripts.total` and `completeness.dropped_events.scripts`, with
`scripts` marked truncated; they do not extend the source-read pass. Repeated
late events for the same ID count once. The original snapshot is not replaced
or reduced by later updates to an existing ID. These omissions do not imply
that a source byte or time budget was exhausted.

Selected script-source collection shares a 32 MiB aggregate UTF-8 retention
budget and the `command_timeout_ms` deadline (default 20000 ms) across the
capture. The byte budget has no runtime override. An oversized source is
omitted while later smaller sources may still fit. When the deadline expires,
remaining source reads are skipped. Script metadata, per-item omission reasons,
and `script_sources` completeness remain available. A single CDP response can
still be materialized up to the separate 64 MiB transport limit before source
admission; the retention budget does not bound that transient allocation.

Bundle parsing and semantic inspection run sequentially in an owned child,
without executing captured code. These are separate phases. `max_heap_mb`
defaults to 1024 MiB V8 old-space (range 128..16384). `analysis_timeout_ms`
defaults to 30000 per script, including startup and transfer.
`total_analysis_timeout_ms` defaults to 300000 across script analysis. A
per-script deadline above the effective total is rejected. A failed or
timed-out script becomes an explicit unknown while completed findings and later
scripts remain available. Total-deadline expiry returns a typed timeout with
partial Evidence and identifies unstarted scripts. `source_map_fetch_timeout_ms`
defaults to 30000 and, after response cleanup completes, is an item limitation, not that analysis timeout. Pending or failed response cleanup returns an error retaining its owner. These
controls are also available as CLI flags with hyphenated names. Worker protocol
and result byte budgets have no runtime override.

One web-bundle capture/analysis is admitted per REA process at a time. Completed
script results share an 8 MiB serialized transfer budget, with host heap
reservation checked before decoding and validating another result.
When the host reservation is what reaches zero, the failure names that heap
headroom and the remaining fixed budget. When the 8 MiB allowance itself is
exhausted, the failure names that fixed budget and says it has no runtime
override. Either stop ends further script launches and returns a typed
resource failure with completed facts and explicit unstarted-script unknowns.
Worker control frames are limited to 64 KiB. Cleanup must confirm child termination
before releasing its private files; failed cleanup retains its exact owner and
blocks replacement until retry succeeds. Cancellation retains completed bundle
facts, including cancellation during final cleanup.

The worker heap setting is not a process-family RSS limit. Node enforces V8
old-space flags; Bun ignores them. Windows Bun instead uses an owned process
commit limit with a 512 MiB runtime reserve; other Bun hosts have no enforced
memory limit. An allocation failure before that Windows limit is reported as
reached still names the configured limit and says it was not reached. These
bounds do not establish an aggregate host-memory limit across other REA
operations or external processes.

Resource-tree inventories distinguish a valid empty `resources` array from a
missing or malformed collection. Invalid resource entries are omitted with
incomplete coverage, while valid resources from that frame and other frames
remain available. Comparing an incomplete resource inventory cannot prove
addition, removal, or equality; a complete empty inventory can prove removal.
Resource records require a nonempty type and a string MIME type; absent or
malformed required fields are recorded as omissions instead of invented defaults.
An explicitly empty MIME type is valid. The optional content size may be absent;
an invalid supplied size remains unknown with incomplete resource coverage while
the resource's other facts are retained. Zero and nonnegative fractional sizes
are preserved.
`resource_key` remains the exact observation identity used by script
reconciliation. Capture comparison groups resources by URL, origin, type and
MIME type, then compares known sizes within a group. If a matched group contains
an unknown size, comparison reports unknown rather than treating the observation
as a resource addition or removal; complete inventory coverage still establishes
when an entire group is absent.

CDP discovery defaults to a 10-second response deadline, configurable per call
on passive browser tools with `discovery_timeout_ms` (default 10000). HTTP
discovery documents use an 8 MiB budget. Browser-socket discovery
(`Browser.getVersion`, `Target.getTargets`) uses the 64 MiB protocol message
budget. Neither byte budget has a runtime override. `list_browser_targets`
accepts `discovery_timeout_ms` and no `command_timeout_ms`, because it performs
only discovery without a post-discovery target command. Other CDP tools use
`command_timeout_ms` (default 20000) for each WebSocket handshake and command
response, separate from the caller-selected observation window, discovery, and
the 5000 ms cleanup grace. A browser-level socket's handshake and the following
`Target.attachToTarget` each receive that full deadline; they do not share one
budget. A stalled handshake or command reports
`provider_timeout` and names `command_timeout_ms` only when that operation
accepts it; caller cancellation still reports cancellation. WebSocket messages
remain subject to the [64 MiB limit](#request-boundary), which has no runtime
override. REA does
not impose a message-count or pending-command quota. On cancellation, it closes
only its own WebSocket,
waiting up to one second before terminating it. Malformed unsolicited events
and malformed replies to pending commands poison the connection so later
commands fail closed. A correlated reply's session ID must match the command's
selected session. An optional method is unavailable only when the browser
rejects it as unknown; other command rejections retain their reported failure.

Network and console coverage starts only after REA attaches and enables the relevant CDP domains. `prior_activity_available` is always `false`; absence from these arrays is not evidence that an event never occurred. Scripts are different: scripts the page parsed before REA attached are still reported under `scripts`. A page that loaded before attach can therefore list its scripts while `network.requests` lacks the requests that fetched them. If CDP reuses a request ID without supplying redirect metadata, REA retains the predecessor observation and marks network coverage incomplete.

Source maps are not fetched by inspection. Bundle analysis fetches them only when `fetch_source_maps` is selected, with exact-origin redirect checks and no credentials, cookies, or referrer. A script that declares its map inline (`sourceMappingURL=data:…`) needs no fetch: passive inventory reports its `source_map_url` as `data:` without the encoded map, bundle analysis decodes the declaration locally under the same `source_map_limits`, original sources resolve against the script URL, and the item reports `declared_url: "data:"` and `effective_url: null` with an `inline-data-url-bytes` response identity when one is retained. Each fetch operation uses `source_map_fetch_timeout_ms` (default 30000) and a default 64 MiB aggregate streamed-response budget across redirects. Select `source_map_limits.fetch_bytes` to change byte admission for the next call. After response cleanup completes, a fetch overrun is an item limitation, not a thrown analysis timeout. Pending or failed response cleanup instead returns an error retaining its owner. A deadline or byte-limit failure remains explicitly unavailable and makes bundle completeness partial. Source-map decoding defaults to 64 MiB for raw resolved identities and 32 MiB for aggregate inline evidence; `source_map_limits.fetch_bytes` and `source_map_limits.output_bytes` own those independent admissions. Failed maps preserve their failure context when it fits; if another context cannot fit, collection stops with the full requested count, the returned processed count, and an explicit unknown-results limitation. Retained mappings and original sources are returned inline. See [source-location limits](web-source-location.md) for the structural decoder bounds. Original source artifacts with `.ts`, `.tsx`, `.mts`, or `.cts` suffixes carry `text/typescript`; other source names retain `text/javascript`.

When a fetched URL exceeds the output budget and its unread response cannot
close, the resource error retains the response cleanup owner and reports the
selected budget as `details.reported_limits.boundary: "output_bytes"` and
`details.reported_limits.maximum`.

See [browser source-map collection results](web-source-location.md#browser-collection-results)
for response identity, retained text, parse coverage, and failure results.

When fetching is selected, source-map `excluded` facts preserve the capture
ledger's reasons and counts for declarations rejected before download. No
disallowed URL details are retained or fetched. `requested` and `processed`
count the admitted fetch requests; exclusions are counted separately. Excluded
declarations make the collection unavailable, or partial when maps were retained.
Each exclusion reason is its own `source_maps` unknown with no
`affected_script_keys`, because the capture keeps only counts. Fetched maps that
were not fully retained are a separate unknown that names their scripts.
An empty collection with no declarations remains `not_requested`.

If the caller cancels while later source maps are being fetched, the failure's
partial Evidence retains the captured page and every completed map item. Its
`normalized_result.kind` is `web-bundle-acquisition` and
`analysis_status` is `not_performed`: no script-analysis result is claimed.
`source_maps.requested` remains the admitted request count,
`source_maps.processed` counts completed items, and any unprocessed requests
have an explicit unknown-results limitation. Capture exclusions remain in the
same collection. The cancellation error keeps the caller's exact reason;
an already observed response resource or cleanup failure keeps its own error
category and cleanup owner.

Source-map items retain the script's `declared_url` separately from the observed
`effective_url`. Successful maps use the latter as their source-resolution base.
Failed fetches retain the last response URL observed within the approved origins;
`effective_url` is `null` when no response was observed. Query parameters are
preserved, and both URLs count toward the inline evidence budget.
An observed URL must fit before its response body is read. If it cannot fit,
remaining map results are explicitly unknown; failed cancellation retains its
cleanup context and resource constraint.
Indexed maps whose decoded mappings cross the next section's starting position
are invalid under [ECMA-426](https://tc39.es/ecma426/2024/), rather than complete
maps with clipped mapping rows. Fetch collection and source tracing share this
validation.

## Non-goals and threat model

The browser provider deliberately does not expose generic CDP commands, `Runtime.evaluate`, WebMCP invocation, navigation, input, downloads, page closure, or browser closure. Screenshot capture is the sole pixel surface and returns an image only when requested. REA disables the domains it enabled, detaches the target session, and closes only its own WebSocket.
Discovery and attachment errors remain primary if closing REA's socket also
fails. The cleanup failure is reported alongside the original command failure;
it cannot replace the operation diagnostic.

This feature is not a browser sandbox or network containment mechanism. The attached page and browser continue running with their existing privileges and may make external requests independently of REA. CDP gives deep access to the selected browser profile, so use a dedicated profile, include only origins you intend to inspect, and treat other same-user processes as outside this boundary.

Response metadata normalizes a `Referrer-Policy` fallback list to its last recognized nonempty policy, including mixed-case tokens. Unknown policy names are skipped; malformed token syntax and lists without a recognized policy remain `null`. This reports the response's declared policy, not the effective policy of a document or an inferred browser default.

## Worker observations

`inspect_web_page` observes related dedicated workers and Service Workers without
pausing or executing target code. `workers[].observation` records the observed
page relationship, worker-scoped execution contexts and script IDs, lifecycle
transitions, network requests, console events, WebSocket connections/frames and
capture completeness. Console text and WebSocket shapes follow the same explicit
selection as page events; older captures may omit these worker event arrays.
Selected script sources
carry the same self-verifying UTF-8 artifacts as page scripts.
Worker scripts retain the producer's nullable length alongside their hash and
language; historical captures may omit length. A reported non-JavaScript
language, including WebAssembly, retains its metadata but is excluded from
JavaScript source capture and static JavaScript matching.

Chrome's page-session attachment proves a dedicated-worker relationship;
related iframe sessions also arm worker attachment within the selected origins.
Service Worker `controlledClients` proves a client relationship through the page,
an owned iframe or a page-owned dedicated worker. An opener or frame relationship can identify a Worker for the page inventory.
The default result omits targets with no established relationship and records
the reason in the Worker completeness counts.
Service Worker version events retain `controls_page`; the ownership field records
the relationship observed during capture. Once that client relationship ends,
further activity is excluded unless the worker was explicitly selected.
Shared workers may serve multiple pages: their URL never establishes an owner.
To observe one explicitly, supply its known target ID:

```json
{
  "name": "inspect_web_page",
  "arguments": {
    "cdp_endpoint": "http://127.0.0.1:9222",
    "target_id": "PAGE_ID",
    "worker_target_ids": ["SHARED_WORKER_ID"],
    "include_script_sources": true,
    "observation_ms": 2000
  }
}
```

The CLI equivalent adds `--worker-target-ids SHARED_WORKER_ID`.

Worker runtime attachment requires a browser-level CDP WebSocket. With a direct
page transport, REA retains available worker inventory and explicit selections,
but reports worker scripts and network requests as unavailable with a transport
limitation. It does not issue browser attachment commands on that page socket.
Explicit selection retains unknown page ownership and still enforces the allowed
origin boundary. The first observation progress notification is emitted after
the page and initial worker observers are armed; external actions can follow it.

Only the observation window is covered. Loaded source is not execution coverage;
registration alone is not cache delivery. `network.requests[].response_source`
preserves the browser's actual Service Worker/disk-cache response flags and
Service Worker response-source classification, with absent fields left unknown.
Redirect records retain the same facts independently of the final response.
Worker response bodies are not fetched. When JSON shapes are requested, retained
request shapes remain available and unfetched JSON response shapes are explicitly
unavailable in each worker's completeness ledger.
Script exports retain these ledgers and worker limitations in `worker_coverage`,
keyed by target ID, including workers that supplied no scripts. Older captures
without a worker observation use `completeness: null`; their coverage is unknown.
Passive capture comparisons include worker scripts by observed target/script ID;
incomplete worker discovery or script coverage cannot prove additions or removals.
Workers omitted for unknown page ownership contribute to the aggregate coverage
counts. Runtime matching uses the retained observations.
Worker requests are scoped to that worker; request IDs must not be joined across
worker sessions. Worker attachments and domains are released on completion,
failure and cancellation; REA does not terminate workers or the user-owned page.
Worker capture uses the existing runtime limits (8 MiB observed event metadata,
32 MiB retained source), with an explicit failure rather than silent truncation.
Worker source reads are serialized across sessions. A worker that detaches during
setup retains unavailable coverage for domains that were not enabled. Runtime
reconciliation checks explicit worker selection against the recorded target IDs
and preserves attachment limits in worker node and relationship coverage.
