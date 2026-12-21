# Website runtime source attribution

REA integrates native Chrome DevTools Protocol inspection and precise V8 coverage through two composable tools. Supply an existing loopback CDP endpoint and a page target from `list_browser_targets`. With omitted origins, REA selects the page's current HTTP(S) origin. The browser and page remain externally owned.

If you listed targets through a
[browser WebSocket](browser-observation.md#browsers-without-http-discovery),
reuse that endpoint and pass the page's `target_id` separately. For example,
with `BROWSER_WS` set to the loopback `ws://127.0.0.1:9222/devtools/browser/<id>`
URL, select the intended page from `normalized_result.targets`:

```bash
rea list-browser-targets "$BROWSER_WS" --json
rea inspect-web-event-listeners "$BROWSER_WS" TARGET_ID '#submit' --json
```

A page WebSocket ending in `/devtools/page/<target_id>` returns
`invalid_request` for the endpoint even when the page ID is correct.

## Observe execution

```bash
rea observe-web-execution http://127.0.0.1:9222 TARGET_ID \
  --observation-ms 10000 --json
```

MCP: `observe_web_execution` with `cdp_endpoint`, `target_id`, optional `allowed_origins` and optional `observation_ms` (default 10000). The operation itself selects instrumentation; no extra approval flag is needed.

Complete Evidence includes source text when REA can read it from the selected
document's verified default execution context. Check source coverage before
assuming a script's text is available. When `detail` is omitted, the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget)
controls inline or summary delivery. The summary counts scripts, functions,
executed functions, requests, sources, and captured UTF-16 units.

When the complete observation and its summary both exceed the agent result
budget, or the summary cannot be retained, a retaining session returns
`resource_constraint` and keeps the complete observation. Follow
`details.reported_limits.agent_budget.next.arguments` to page that record.
Those arguments select `evidence-json`; the same retained parent also supports
the web-execution views below. The observation has already run, so repeating
it resets coverage counters. Sessions without retention or without
`inspect_analysis_view` return complete Evidence within the transport limit,
and explicit `detail: "complete"` requests it inline within that limit.

Page the retained observation with
`inspect_analysis_view` view `{"kind":"web-execution","collection":...}`:

- `functions`: coverage rows, filtered by `script_ids` or `executed_only`;
- `requests`: filtered by `methods`;
- `sources`: script metadata filtered by `script_ids`, with the lowercase
  SHA-256, UTF-8 byte count and UTF-16 code-unit count for captured text,
  or a reason for unavailable or excluded text;
- `source-text`: one script's text by `script_id`, `offset` and `limit` in
  UTF-16 code units.

For functions, requests and sources, `offset` counts matching rows. The page
byte budget can shorten a page even when more rows match. Keep the same
filters and use `coverage.next_offset` as the next `offset` until it is `null`.
Adding the requested `limit` to the current offset can skip rows. For
`source-text`, the continuation offset counts UTF-16 code units.

Use `view.collection` to interpret every row in `items`. Both tools' full
output schemas validate rows against that collection.

`detail: "complete"` returns everything inline. On the CLI,
`--detail summary` requires `--evidence_output`.

Starting precise coverage resets counters and prevents optimized execution until REA stops it. This changes timing/JIT behavior. REA requests accurate call counts and detailed ranges, takes one resetting sample, stops coverage, disables enabled domains and detaches its own connection. It does not navigate, click, evaluate selected application code or close the page.

Wait for the armed event before performing the action.

- CLI writes `rea_progress` JSON to stderr. Wait for that object's
  `phase: "browser_execution"`, `completed: 1`, and `total: 2`.
  Evidence remains on stdout.
- MCP callers supply `_meta.progressToken`. Wait for the notification with
  that token and message
  `browser_execution: Browser execution observation armed; perform the requested action now`. CLI SIGINT/SIGTERM and MCP cancellation await instrumentation cleanup; unconfirmed cleanup is an error with the target, failed commands and previous failure.

Results retain:

- The selected target, frame and document loader identity; local armed/end timestamps and separate backend monotonic coverage timestamps.
- Each admitted function or block range has `start_offset` and exclusive
  `end_offset` in UTF-16 code units. Use these offsets to slice the matching
  script text. `source_bounds` is `verified` when REA checked the range against
  captured text and `unknown` when the text was unavailable. The range's
  `count` records executions. Do not add counts across nested or overlapping
  ranges.
- Main-document script inventory, exact session script IDs, resource start coordinates, sourceURL/source-map declarations, producer hash and independently computed UTF-8 text digest.
- Armed-window requests from the selected main frame and selected origins, complete reported initiator objects (including stack hierarchy/descriptions), derived callsites, exact script-ID associations and unresolved async parent IDs. Source association does not establish UI causality. Callsite and listener `line_number`/`column_number` values are CDP's zero-based lines and UTF-16 columns in the resource named by `url`. With a `script_id`, that is the script's enclosing resource: the script file for an external script, or the HTML document for an inline script. `resource_start` is where the script text starts in that resource. A callsite with an empty `script_id` comes from the request's reported initiator rather than a script call frame, such as markup that the parser read in a document or a module import in a script file. It still locates a position in `url`, but has no session-script association, so it cannot be joined to captured source or `resource_start`. `trace_web_source_location` takes one-based, script-relative lines and zero-based UTF-16 columns.

For an external script, where `url` is the script file, use `line = line_number + 1` and keep `column = column_number`; this also applies to an empty-`script_id` initiator position in a script file. For an inline script, which requires a `script_id` and its `resource_start`, use `line = line_number - resource_start.line_number + 1`. Subtract `resource_start.column_number` from `column_number` only when `line_number === resource_start.line_number`; keep the reported column on later lines. Columns remain zero-based. This conversion requires known source-start and column coordinates; preserve unavailable coordinates as unknown. Chrome reports a negative start column for some inline scripts, such as one in a helper frame, and positions on that script's first line include it. REA keeps those columns as reported rather than failing the observation; a negative column does not locate a column in `url`, but the subtraction above still gives the script-relative column.

The coverage counter interval starts at backend acceptance before the armed receipt and ends at the resetting sample after the local timer. Counts may include execution during these command intervals; request events are restricted to the locally armed window. The result retains both backend timestamps and the distinct local clock.

Source metadata remains collected through receipt of the resetting sample, including scripts parsed during the final command. REA then freezes this inventory for source joins. Fatal protocol parsing failures terminate the observer even when no command is outstanding; listener inspection checks producer failures after its final document assertion.

A document replacement ends the window; final coverage then remains unavailable. Missing coverage is unknown: an already loaded script may be absent from a sample. A detailed request also does not guarantee block granularity for already compiled functions. If `is_block_coverage` is false, the function-only ranges are observed and branch execution remains unknown. Native Chrome verification reproduced block coverage in the first window and function-only coverage in a subsequent window, including without REA.

Same-document navigation such as `history.pushState()` remains valid when the frame and known loader identity stay stable and the current origin is allowed. Unknown loader identity retains a conservative URL check; newly reported or replaced loaders are rejected. Malformed producer events end an armed window immediately and trigger cleanup, independently of the selected duration.

Target detachment ends the window with `session_detached`, even when the browser's root connection stays open. An `Inspector.targetCrashed` event ends it with `target_terminated`. A lost transport records `transport_disconnected` in browser observation; execution capture returns the typed transport failure. These outcomes retain the selected target and the observed lifecycle fact.

When an ended session cannot acknowledge cleanup, the operation returns a failure with the failed commands and original typed producer reason. Completed capture facts retained with that failure report cleanup as `unconfirmed`; only the session cleanup owner can mark a successful result `confirmed`. Such retained Evidence preserves coverage, sources, target and listener facts without becoming a successful operation. A caller cancellation remains primary when an incomplete retained snapshot cannot be promoted to completed Evidence. A coverage-stop failure also retains the observed window's end reason in its diagnostics; cleanup remains unconfirmed until the owning session can resolve it.

Child frames, workers, service workers, WebAssembly, chronological execution order and framework-specific causal interpretation are outside this operation. Script ownership comes from frame/context metadata, never URL equality. Repeated URLs and synthetic names therefore retain separate identities.

Observed script metadata remains available when ownership is unknown; source text and source association remain excluded or unknown. Request/initiator resource URLs omit transport userinfo. Stack and script URLs can also be inert `sourceURL` names: REA preserves declared names and unknown representations, and only removes script URL userinfo when stable producer metadata explicitly reports `hasSourceURL: false`. This policy also applies when metadata arrives after a request. Unknown producer extension fields and source-map declarations are preserved.

## Inspect a node's listeners

```bash
rea inspect-web-event-listeners http://127.0.0.1:9222 TARGET_ID '#submit' --json
```

MCP: `inspect_web_event_listeners` with the same scope and an explicit CSS `selector`. Native DOM selection inspects the first matching node in the main document.

When setting `--allowed-origins`, include the page origin. For example, a
page at `http://127.0.0.1:3000` can load a classic script from
`http://127.0.0.1:4000` that registers a click listener on `#submit`.
Passing only `--allowed-origins http://127.0.0.1:4000` returns
`target_unavailable` with `details.reason: "target_not_allowed"`.

With the default page scope, the listener can still have
`location.url` on port 4000 and a matching `sources` entry with
`source.state: "captured"`. The script ran in the main document's
default world. Join `location.script_id` to `sources[].script_id`
even when the script and page origins differ.

If `normalized_result.listeners` is empty, check `selected_node.match` in
the same result:

- `not_found` means the selector matched no node. `backend_node_id` is null.
- `found` means the first match returned no direct listeners. For example,
  if only the second of two buttons has a click handler, `button` can return
  an empty list. Use `#submit` if that is the second button's ID.

A malformed selector such as `[` returns `invalid_request`.

An open shadow root is a separate search scope. For example, if a
`#host` element contains a shadow tree with a `#save` button, a
[browser scenario](browser-scenario-contract.md) can click that button
with the CSS locator `#save`. The same selector in
`inspect-web-event-listeners` returns `not_found` because the document
query does not enter the shadow tree. Selecting `#host` finds the host
but omits the button's direct listener. Neither result establishes that
the button has no handler.

Two `click` rows can share the same callback location. Check `use_capture`
before counting them as duplicates. For example, a button can register the
same function twice:

```js
button.addEventListener("click", handle, { capture: true, once: true });
button.addEventListener("click", handle);
```

Repeated inspections leave both registrations in place. After a click that
invokes both, only the row with `use_capture: false` remains. Its
`execution` is still `unknown` because the listener list records only
current registrations.

The result contains directly registered listener types/flags, callback coordinates, source identity/text/digest and execution unknowns. REA uses native DOM/DOMDebugger operations and releases its own remote object group. It never invokes a listener or dispatches an event. Delegated ancestor listeners, descendants, closed shadow roots and framework registries are not enumerated.

## Bounds and verification

Each protocol message has a 64 MiB budget; script/context metadata and request metadata each have an 8 MiB retained budget. Request retention charges the projected request and initiator facts, including final source binding; discarded request bodies and headers do not consume that retained allowance. Complete retained source text has a 32 MiB budget. Retention overruns return a typed resource constraint naming the allowance, observed bytes and fixed limit; malformed evidence remains an output failure. Neither returns partial success. Each command and the complete inspection/source-join phase use `command_timeout_ms` (default 20000). Cleanup uses a separate 5000 ms grace; `command_timeout_ms` does not raise or shorten it, and this release has no runtime override for that grace. Transport closure follows the grace. Both CLI and MCP use the same positive 32-bit millisecond observation-duration contract. REA does not control the externally owned browser's CPU or memory.

`npm run verify:browser:runtime` uses caller-supplied `REA_BROWSER_EXECUTABLE` and the native `ps` command on Linux/macOS against an owned synthetic fixture, through real public CLI and stdio MCP. It checks exact Unicode/CRLF text/digests, same-URL identities, same-document navigation, inert declared names, executed and zero-count branches, function-only unknowns on repeated observation, listener selection, initiator association, actual arming and preservation of the external page. A separate fixture page closes during an armed MCP window to verify prompt termination and inline cleanup diagnostics. The optional positional entrypoint to `scripts/verify-browser-runtime.mjs` permits the same checks against an isolated installed tarball.

Real workflow coverage is Linux x64 / Chrome 153 / Node 24. Other browser engines and host workflows remain unverified. The conditional `real-web-runtime` CI lane acquires Chrome only for relevant changes; ordinary unit/static checks need no browser.

Primary protocol references: [Profiler and Debugger](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/js_protocol.pdl), [DOMDebugger](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/DOMDebugger.pdl).

Source ownership requires both the selected main frame and producer evidence for its default execution world. Extension/automation isolated worlds, worker worlds and unknown worlds cannot establish website source joins. Contradictory world metadata stays unowned. Referenced source records retain the reported execution context and script auxiliary context metadata; source text is read only for proven main-document default worlds.

Known script/context identities are monitored through asynchronous source completion after the sample cutoff. A changed identity excludes its retained text, frame attribution, coverage and request/source joins. Chromium's specific native CSS syntax rejection returns an input error for `selector`, including the selected target; unrelated node, command and transport failures retain their original category.
