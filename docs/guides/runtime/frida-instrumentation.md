# Frida instrumentation

REA exposes Frida device and process discovery, attach or spawn sessions, and caller-authored JavaScript instrumentation through the CLI and MCP. The Node bindings are an optional package dependency and load only when a Frida operation runs. REA does not install Frida server on a target.

For remote devices, pass a host with an optional port (`host[:port]`; bracket IPv6 addresses) and any token, certificate, origin, or keepalive options on that operation. The keepalive interval is measured in seconds, matching Frida Core 17.31.1, the version of the pinned optional `frida` binding. Authentication values are held only for the active call or session and are excluded from Evidence. Do not embed credentials in the endpoint address.

MCP exposes `list_frida_devices`, `list_frida_processes`, `start_frida_session`, `load_frida_script`, `resume_frida_session`, `unload_frida_script`, `frida_session_status`, and `close_frida_session`. A spawned process starts paused so scripts can load first. Closing unloads session scripts and detaches. If cleanup fails, the session remains available for cleanup retry but refuses new script loads and resume requests. If a spawn remains paused, REA resumes it only after script cleanup or session detach confirms the instrumentation is released; if both cleanup paths fail, the target stays paused and the cleanup error is retained. REA never kills the target. MCP sessions end with the server process. A script file `path` over MCP must be absolute, because the server's working directory is not the caller's. The one-shot CLI command `instrument-with-frida` accepts one inline script or script file (`--script-file` resolves a relative path against the CLI's working directory), observes messages for a bounded duration, and returns Evidence with the source hash and captured messages.

`list_frida_devices` returns `binding_version`, the installed Node `frida`
package version, or `null` when it cannot be read. Each device has
`system_parameters` with one of these states:

- `observed`: the device reported its OS, `platform`, `arch` and `access`
  (`full` or `jailed`). A missing OS version is `null`.
- `unavailable`: the selected device gave no answer. `reason` says why, and the
  other devices are still listed.
- `not_queried`: REA did not contact the device.

REA queries this computer and the one device you select with `device_id` or
`remote`. Querying connects to the device, so REA leaves the others alone. It
never queries Frida's `barebone` debug-stub device, even when selected, because
connecting can pause its target. The query attaches to no process and loads no
script. `system_parameters` omits the system name, serial identifiers and
network interfaces that Frida reports; `device_id` and `name` can still identify
a device.

Use `list_frida_processes` with an optional positive integer `limit` and a
zero-based `offset`. The CLI accepts `--limit` and `--offset`. REA enumerates
the device, then sorts paged results by numeric PID and returns the requested
slice. `total_processes` counts observed processes and `truncated` indicates
whether the page omitted rows. Omitting both arguments returns every observed
process in provider order. Each call enumerates again, so process starts and
exits can shift rows between pages.

`instrument-with-frida --json` returns the Evidence record directly, matching MCP; the session cleanup observation is at `normalized_result.cleanup_error`. If final provider cleanup fails or cancellation arrives during it, the typed error retains completed Evidence in `details.partial_observation`. Discovery commands retain their device or process report in the same field.

For state and capture-coverage checks, pass `{"session_id":"SESSION_ID","detail":"summary"}` to `frida_session_status`. Each call reads the observed session state and retains the complete observation. The reply is an `inspect_analysis_view` Evidence summary with the session identity, state, scripts, `messages_retained`, and `messages_truncated`; message payloads remain in its `parent_evidence_id`. The count covers retained queued messages, not every target event.

The `detail` choice controls delivery only, not how much state is observed:

- `summary` retains the complete observation and returns the summary above.
- `complete` requests the full observation inline, including its message
  payloads, even when it exceeds the agent result budget. The MCP transport
  limit still applies.
- Omitted returns the complete observation inline when it fits the
  [agent result budget](../../reference/limits-and-recovery.md#agent-result-budget)
  Larger observations can use a retained summary when the session offers
  Evidence retention and paging. The reply is `{"summary": ..., "delivery": ...}`
  when that summary fits the budget and can be retained. `summary` is the same
  summary view. `delivery.next` is
  the `inspect_analysis_view` call that pages the complete observation, and
  `delivery` also reports `evidence_id`, `budget_bytes` and `complete_bytes`.
  If the summary itself exceeds the budget or cannot be retained, MCP returns
  a `resource_constraint` error instead; `details.reported_limits.agent_budget`
  carries the same `next` paging call and the complete observation remains
  retained.

The status is historical: paging or exporting its retained Evidence does not
query the live session again. Call `frida_session_status` again for current
state, and export the complete parent before the server closes if its message
payloads must survive the session.

When `state` is `detached`, the reply includes `detachment.reason`, Frida's reason for the detach: `application-requested`, `process-replaced`, `process-terminated`, `connection-terminated`, or `device-lost`. It is `unobserved` when the session was detached but Frida delivered no reason. When the target crashed, `detachment.crash_summary` carries Frida's one-line crash summary. A detached session refuses new scripts and resumes; read its remaining messages with `frida_session_status`, then release it with `close_frida_session`.

A summary's selected fields look like this (excerpt):

```json
{
  "summary": {
    "state": "running",
    "messages_retained": 50,
    "messages_truncated": false
  }
}
```

Use `get_evidence_bundle` with `detail="summary"` and `filters={"evidence_id":"PARENT_ID"}` to discover parent metadata without message payloads. Filters apply to `summary`, `records`, and `links` delivery; `complete` returns the canonical bundle and refuses filters. Use `export_evidence_bundle` for the complete canonical bundle, then select the record whose `evidence_id` matches `normalized_result.parent_evidence_id` from the status summary. To use the existing CLI `inspect-analysis-view`, extract that record into a standalone Evidence JSON file and select it as an Evidence-file source with `view={"kind":"summary"}`. Reading retained Evidence does not refresh a live session or verify a process after exit or PID reuse.

Failed startup cleanup retains acquired Frida handles, including a paused spawn that has not attached, for later cleanup retries. Its remote connection stays leased until session detach and target resume complete. CLI commands await provider cleanup before returning; MCP retains these resources for cleanup when its server closes. Server shutdown stops admitting new Frida operations and waits for admitted startup, discovery, and queued work before releasing their resources. A failed cleanup remains reported and can be retried by closing the server again, rather than treating an unregistered session as fully released.

Frida scripts execute inside the selected target with that process's memory, filesystem, and network authority. Local device lookup waits 1000 ms. This release has no runtime override for that lookup; another REA timeout does not raise it. Remote endpoints do not use that lookup. Message capture defaults to 16 MiB per session, 4 KiB per type, 32 KiB per error text field, 250,000 JSON nodes and depth 64. Select `capture_limits` on `start_frida_session` or `instrument_with_frida` before observing: `session_bytes`, `message_type_bytes`, `message_text_bytes`, `json_nodes`, and `json_depth`. Omitted fields keep these defaults. The session allowance includes JSON/base64 expansion, the envelope and metadata; a budget too small for one complete event retains no event. Depth is bounded to 992 levels, reserving eight enclosing message/status/Evidence containers within REA's shared JSON representation limit. These are retention budgets, independent of target authority, observation duration and MCP/client delivery limits. The selected policy is fixed for that session and returned as `capture_limits` in observations; no REA restart is required. The CLI exposes `--capture-session-bytes`, `--capture-message-type-bytes`, `--capture-message-text-bytes`, `--capture-json-nodes`, and `--capture-json-depth`. Evidence names the effective control when that observation dropped data. Changing a budget requires choosing a new session or experiment and cannot recover already discarded live observations. Script source is not stored in Evidence; its selected path and SHA-256 digest are. For a file, `source_sha256` identifies the original selected bytes. Invalid UTF-8 continues to use replacement decoding; Evidence then records that limitation and `raw_result.source_representation` with the encoding, decoding mode, and `loaded_source_sha256` of the UTF-8 string passed to Frida. Valid UTF-8 files and inline scripts do not need this additional representation fact. Evidence retains non-authentication target selection such as device or endpoint, mode, program or PID, and spawn arguments. Authentication values remain excluded. Results report the observed session and messages, while unsupported platform metadata remains unknown. A request cancelled before a Frida operation starts has no provider effects. If cancellation arrives during a native Frida call, REA waits for that call to return, then closes any session it created and returns the observed session as a partial observation. A cancelled script load on an existing session releases only its new script before queued operations can run; the session and previously loaded scripts remain available. If cancellation is observed when the native call returns, partial Evidence retains the source identity and captured messages even if that call rejects, including messages emitted during awaited cleanup. The caller's cancellation reason remains primary and a native rejection is retained as a sanitized diagnostic. A failure already observed before cleanup stays primary if cancellation arrives during cleanup. The cancellation cutoff is REA's observation of native completion, rather than a claim about unobservable native event order. `script_id` is REA's load-attempt identity. When creation rejects without returning a handle, `script_cleanup: "no_handle"` means REA acquired no handle to unload; it does not prove that the engine performed no work. Once the provider commits a successful load, later request cancellation does not unload that script; use `unload_frida_script` to release it. If script cleanup fails, the script remains owned and a paused target cannot resume until the pending instrumentation is released. Queued script loads, resumes, and unloads check cancellation before dispatching native effects. Cancellation Evidence separately reports whether a target resume was observed, whether instrumentation cleanup completed, and that final target liveness remains unknown. REA does not kill the target. Remote discovery retains its observations and reports a separate cleanup error if the temporary connection cannot be removed.

The [Frida Core API](https://frida.re/docs/frida-core-api/) documents device management, sessions, and script loading; the [JavaScript API](https://frida.re/docs/javascript-api/) documents target-side instrumentation. [Luma](https://luma.frida.re/) is Frida's standalone GUI; REA does not automate or control it. `npm run verify:frida` requires a Linux host with the optional Frida binding and uses a short-lived local Node.js fixture created by the verifier. Add `-- --address HOST:PORT --pid PID` to run the separate remote attach lane against a caller-selected target. Mock tests do not establish real device/server compatibility.
