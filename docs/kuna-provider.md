# Kuna provider

[Kuna](https://github.com/Noelo-Lab/kuna) is an Apache-2.0 decompiler distributed as one `kuna` executable. For a new installation, use Kuna 1.1000, REA's recommended verified release. REA uses a `kuna` you supply; it does not download, install, update or bundle Kuna. REA accepts other releases; `rea doctor` and analysis Evidence report them as unverified. Verification compares the reported version; it does not authenticate the executable. Analysis profiles retain the observed version and executable digest, independently of REA's current verified-release policy. The 1.1000 real-provider checks ran on macOS arm64 and on Ubuntu 24.04.1 LTS under WSL2 (x86_64). Native Windows and native Linux hosts outside WSL2 have not been verified with that release.

Kuna is static: it reads the selected image and never executes it. A source-built kuna needs its compiled specifications, which it finds through `KUNA_SPECS` or `SLEIGHHOME`. REA forwards each variable from the provider's selected environment when that environment sets it, and does not read the ambient process environment. The selected path and a content digest of that tree are part of the analysis profile and the export cache key. A relative path is resolved to an absolute path from REA's working directory when the configuration is read; the identity scan and the child both use that absolute path. A path that cannot be resolved is a configuration error. An unidentifiable tree gets one `reuse_fence` minted with the resolved profile and reused for later inspection and launch, so the export key matches the committed profile. Installation reads each selected tree under the function timeout (`REA_KUNA_TIMEOUT_MS`), or under the version-probe deadline when that timeout cannot be read. Each child spawn re-reads the tree under its own deadline, cancellation and cleanup owner, and is refused when the tree differs; a timed-out installation read is retried under the next accepted `kuna.function_timeout_ms`. A request that does not spawn a child does not read the tree. A release kuna carries its specifications and needs neither variable.

This profile change makes earlier Kuna analysis snapshots and resumable directory
exports incompatible, even with the same Kuna executable. Keep the old files:
their recorded Evidence remains historical. To continue analysis, open the
binary without the old snapshot and save a new one, or choose a new export
directory. Existing snapshot Evidence can be extracted from its
`evidence_bundle` JSON member and imported as a separate Evidence bundle; that
does not restore cached workflow entries or resume the old directory export.
For example, using `jq` and a new output path:

```bash
jq -e '.evidence_bundle | select(type == "object")' old-snapshot.json > history.json
rea evidence-import history.json --json
```

The CLI command validates the bundle in a one-shot session. To use the records
in an MCP session, call `import_evidence_bundle` with the extracted file path.
This validates the embedded bundle, not the rest of the snapshot container.

## Configure

Doctor uses the selected client's effective registration environment. An
unresolved setting that affects the probe keeps readiness unknown rather than
falling back to the terminal account. Kuna's home-based cache fallback includes
`USERPROFILE` when `HOME` is absent; an explicit cache root or a selected nonempty
`HOME` makes that fallback irrelevant. These home settings are probe dependencies
and are not persisted as ambient provider registration settings.

```bash
export REA_KUNA_COMMAND=/absolute/path/to/kuna
rea doctor --provider kuna
```

To keep the path without exporting it in every shell or editing each client
registration, save it once with
`rea config --set REA_KUNA_COMMAND=/absolute/path/to/kuna`. An environment value
still wins over the saved one.

In `rea doctor --provider kuna --json`, find Kuna in `providerInspections`.
`configured: true` means the effective `REA_KUNA_COMMAND` is nonempty.
If `available` is false, check the `installation` code before changing the path:

- On Linux and macOS, `not_configured` means the command is unset or empty.
  With `executable_missing`, check the configured path on the host running REA.
- On native Windows, `unsupported_host` takes precedence even if the command is
  empty. Doctor reports the same `configured` value in the check's
  `details.configured` and skips the executable probe. Follow
  [Windows with WSL2](#windows-with-wsl2) and run doctor there.

Doctor and runtime share one readiness decision: valid Kuna settings and a
`REA_KUNA_COMMAND` that is an executable regular file. Doctor reports it as the
`installation` check. If it fails, doctor stops there. If it passes, the
provider is available and doctor reports two additional health checks
that do not decide availability. The `version` check
runs `kuna --version` and fingerprints the executable, and `cache` inspects the
cache root without creating it. Runtime does not run these probes when it
reports availability; opening a target runs the version probe. `rea setup`
lists Kuna as a ready provider only when every Kuna check passes. Setup copies an explicit `KUNA_SPECS` or `SLEIGHHOME` into that client's registration with the other Kuna settings.

Select it explicitly with `--provider kuna`, MCP's `open_binary.provider_id: "kuna"`, or `REA_ANALYSIS_PROVIDER=kuna`. With Kuna and another provider configured for the same target, `auto` reports `ambiguous` instead of choosing one.

## Windows with WSL2

Kuna is a Linux or macOS executable, and REA refuses a native Windows host before opening a target. Windows users can run REA and Kuna inside WSL2 instead:

1. Install WSL2 with a Linux distribution and a Node.js release supported by REA inside that distribution.
2. Download the Kuna 1.1000 Linux x86_64 release inside WSL2. Do not use the Windows Kuna archive.
3. Set `REA_KUNA_COMMAND` to the Linux absolute path of that executable, for example `/home/<user>/.local/bin/kuna`.
4. Run `rea doctor --provider kuna` and the MCP client inside WSL2, not from a native Windows shell.

Do not point `REA_KUNA_COMMAND` at a `C:\` path from WSL2; that is a Windows executable path, not a Linux host path. Native Windows remains unsupported even when the file is reachable through `/mnt/c`.

The WSL2 checks used Ubuntu 24.04.1 LTS (WSL2 kernel 5.15.167.4), Linux Node.js 24.22.1, and Kuna 1.1000 for x86_64. Doctor reported the installation, version, and cache checks healthy; `list-procedures` read a PE inventory; `decompile` returned pseudocode; and a forced function timeout left no Kuna process behind.

Ordinary readiness cancellation returns `cancelled` (CLI SIGINT/SIGTERM exits
130/143); an earlier recorded timeout or physical failure keeps its diagnostic.
Completed version, hash and script observations remain in `kuna_installation`
with `status: "partial"` and `completed_hash` when available. Typed errors carry
this in `details.diagnostics`; doctor cleanup checks carry it in their `details`.
Omitted fields remain unobserved; availability remains unknown until readiness
completes. Cleanup retries keep both the observations and the exact file owner.

| Setting                       | Default                                                                                                                                 | Meaning                                                                                                                                                                                  |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REA_KUNA_COMMAND`            | none (required)                                                                                                                         | Absolute path of the `kuna` executable.                                                                                                                                                  |
| `REA_KUNA_CACHE_DIR`          | `~/Library/Caches/rea/kuna` (macOS), `$XDG_CACHE_HOME/rea/kuna` (Linux; `~/.cache/rea/kuna` when `XDG_CACHE_HOME` is unset or relative) | Absolute directory REA owns for project exports. Kuna's own spec cache also lives here, not in your Kuna cache.                                                                          |
| `REA_KUNA_CACHE_MAX_BYTES`    | 4 GiB                                                                                                                                   | Size cap; least recently used exports are evicted above it.                                                                                                                              |
| `REA_KUNA_PROJECT_TIMEOUT_MS` | 30 minutes                                                                                                                              | Deadline for project export, graph, reference, and string scans.                                                                                                                         |
| `REA_KUNA_TIMEOUT_MS`         | 120 s                                                                                                                                   | Deadline for a standalone function decompile or inventory.                                                                                                                               |
| `REA_KUNA_JOBS`               | 1                                                                                                                                       | `decompile-project --jobs`. 1 is Kuna's reference answer; more jobs finish sooner but lose callee-first prototypes, and change about 40–60% of function bodies on the measured binaries. |

Pseudocode read from a parallel project export includes a prototype-context
limitation in its Evidence, including in function dossiers and composed
workflows. Early single-function results have their own source limitation.

A single-function decompile, inventory, string, graph or xref run that exceeds its deadline fails as `provider_timeout`, naming the setting that owns the deadline. Change the reported budget for newly accepted operations with `update_analysis_settings` using `kuna.function_timeout_ms` or `kuna.project_timeout_ms`. A project export that exceeds `REA_KUNA_PROJECT_TIMEOUT_MS` is an export failure instead: requests that need the export report `capability_unavailable` with the export's own retry guidance.

ELF and thin Mach-O executables are admitted for x86-64, AArch64 and ARM. PE/COFF is admitted only for x86-64; a PE image for another architecture, including 32-bit x86, reports `architecture_unsupported` before a child starts. Universal Mach-O is still rejected with a typed reason. A PE opens at its own header image base and `.pdata` bounds are kuna's, not REA's. Kuna still runs only on Linux and macOS: a native Windows host is refused before any target is opened. See [Windows with WSL2](#windows-with-wsl2) for running REA and Kuna inside WSL2.

## What Kuna answers

| Tool                                                        | Source                                                                                                                           |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `list_procedures`, `search_procedures`, `procedure_address` | Kuna's callable inventory (`kuna functions --json`), including import slots but not [Mach-O data](#mach-o-data-entries)          |
| `address_name`                                              | Function entries, then the data labels Kuna's export assigns                                                                     |
| `procedure_pseudo_code`, `batch_decompile`                  | The project export, or a single-function run while the export builds                                                             |
| `procedure_assembly`                                        | The project export's labeled listing                                                                                             |
| `procedure_callers`, `procedure_callees`                    | Call-kind edges from a lazy, body-free Kuna graph; synthetic import nodes are accepted by address                                |
| `list_strings`, `search_strings`                            | Typed string candidates from one cached, reference-free scan; exact-address, literal and ECMAScript regex selection              |
| `xrefs`                                                     | Exact-address incoming reference sites, with forwarding aliases filtered explicitly                                              |
| `read_bytes`                                                | The file's bytes at an address, with [loader pointers applied](#bytes)                                                           |
| `analyze_function`                                          | Pseudocode and assembly from the export, plus call relationships; typed references, comments, strings and CFG remain unavailable |

Kuna's inventory gives some entries aliases, such as ELF versioned-symbol names and generated `sub_` names. Name selectors accept an alias that names one entry and list every entry a shared alias names. `search_procedures` matches aliases too: each entry appears once under its primary name, with the matching aliases in `matched_aliases`. `list_procedures` shows primary names only.

Typed procedure references, basic blocks, byte searches, address-to-file mapping, annotations and type recovery are not available from this provider. Use another provider for those operations.

## Use your own function map

Kuna finds function boundaries itself. On a stripped or hand-written image it can split one function in two, or miss an entry and merge two functions into one body. If you already know the boundaries, for example from `.pdata`, a symbol file or an earlier analysis, pass them when you open the target:

```bash
rea list-procedures /absolute/path/app.exe --provider kuna \
  --function-bounds /absolute/path/map.txt
```

In MCP, set `open_binary.function_bounds_path` to the map's absolute path. The map has one range per line:

```text
# START-END (END is exclusive) or START+SIZE, then an optional =NAME
0x140001000-0x140001030=parse_header
0x140001040+18
```

- Each range is exactly one function. Kuna refuses the whole map if a line does not parse or two ranges overlap.
- Kuna still looks for functions outside the map. `--function-bounds-only` (`function_bounds_only: true`) leaves those out, so the inventory is the map, and other addresses are refused.
- `list_procedures` and `search_procedures` record the map in `raw_result.function_bounds`: its SHA-256, how many ranges it lists, how many functions Kuna found outside it and how many starts it dropped inside it.
- REA records the map's SHA-256 when the target opens and gives Kuna a private copy that matches it. If you edit the map, open the target again; a different map gets its own project export.
- `xrefs` and strings do not use the map. Kuna's reference scan walks the code from its own function starts, and each `xrefs` answer says so.

A map needs Kuna 1.1021 or later, which is newer than the release REA verifies. Other providers refuse a target opened with a map.

## How answers are produced

The first text or assembly request in a session looks for this target's export in the cache. `list_documents` reads the selected path without initializing analysis. Inventory, function lookup, string queries, call relationships and xrefs do not start a C export. A data-name lookup starts it only when the address is absent from the function inventory. The export is keyed by the target's SHA-256, the Kuna executable's SHA-256, its version, `--jobs`, and any selected `KUNA_SPECS` or `SLEIGHHOME` path together with the content digest committed in the analysis profile. No selected specification keeps the key used when those variables are unset.

- **Warm cache:** analysis reads reuse the verified export. A fresh server verifies its file digests once, even for concurrent first requests; that cost scales with export size.
- **Cold cache:**
  - REA starts `kuna decompile-project` in the background on a private copy of the target.
  - Meanwhile, pseudocode comes from one `kuna decompile --addr` run. Name and address lookups, and listings, use the inventory the export takes with `kuna functions --json` before it decompiles. The session runs `kuna functions` itself, under `REA_KUNA_TIMEOUT_MS`, only when no export is building (an inventory-only request does not start one) or the export ends without an inventory.
  - Requests for the same function share one run; it stops when its last waiting request is cancelled. Each run analyzes the whole image again in its own process, so one REA process runs at most as many at once as the host has cores beyond `REA_KUNA_JOBS` (at least one). Further requests wait in order, and a waiting request is answered from the export if it finishes first. A run whose stop REA cannot prove keeps its slot until `close_binary` proves it stopped.
  - The session keeps each completed single-function text, up to 16 MiB in all with the least recently used dropped first, and answers repeats from it until the export can. After a failed export that lasts for the session.
  - Assembly and data names wait for the export; progress notifications report the wait every ten seconds. A session does not rebuild a failed export: requests that need it fail with `retryable: false`, the export's failure, its captured Kuna output and what to change before reopening the target. REA does not expose per-function records from a failed project export, even if the retained Kuna diagnostic refers to them. Single-function fallback Evidence reports the failed state and this limitation. If cleanup remains incomplete, its error takes precedence and `close_binary` retries the retained resources. Change the deadline for a newly accepted project export with `update_analysis_settings` using `kuna.project_timeout_ms`; a failed session does not restart its export, so close and reopen the target to start another. `REA_KUNA_JOBS` is read when REA starts, so changing it requires a restart. Pseudocode keeps using single-function runs.
  - A single-function answer says so in its limitations. It lacks the export's whole-program prototypes, so a later request can return different text for the same function.

Pseudocode, assembly, `analyze_function` and data-name answers record where their text came from in `raw_result.source`: `single-function`, or `project-export` with the cache directory. `procedure_pseudo_code` and `procedure_assembly` answers from the export also name the file, byte span and the file's SHA-256. Combined `analyze_function` answers retain both facet records in `raw_result.source.files`, each with its file, digest and byte span. Both texts come from one export; losing that project retries the complete report. Listings and procedure lookups carry no `raw_result`; omitted [Mach-O data entries](#mach-o-data-entries) are reported in their limitations. Agents can open or search the export's `.c` and `.asm` there directly when that is cheaper than calling a tool per function. Text read that way is target-derived, like any decompiler output, but it bypasses the untrusted-content marker that REA's tool results carry.

The session owns the background export. `close_binary` or the end of a CLI
command cancels the export unless another session still needs it. A one-shot
CLI decompile can use a single-function run while the export builds. Check
`raw_result.source` to see which path supplied the result. Requests such as
`procedure_assembly` and `analyze_function` wait for the export.

The assembly label index is scanned once per export reader. Cancelling a request stops its wait without interrupting other readers; closing the session aborts and drains the shared scan before releasing its files.

Regex procedure and string search uses ECMAScript Unicode matching in a cancellable worker with a matching deadline and a worker old-generation heap. Literal matching remains the default. Cancellation or a matching deadline leaves the session available. The deadline is `REA_REGEX_MATCHING_DEADLINE_MS`, a positive decimal integer from 1 to 2147483647 ms. Unset uses 5000 ms. A larger value is refused because Node schedules a delay past that signed 32-bit bound as 1 ms. Invalid values are configuration errors and do not fall back to the default. Change the budget for newly accepted searches using `update_analysis_settings` and `regex.matching_deadline_ms`; changing the launch environment requires a restart. A deadline failure names the effective milliseconds, known source, default, and maximum. The worker old-generation heap does not raise it. The worker heap request is `REA_REGEX_WORKER_HEAP_REQUEST_MIB`, a decimal integer from 7 to 16384 MiB. Unset uses 128 MiB. A request below 7 MiB aborts the worker during startup, and a larger value is refused. Invalid values are configuration errors and do not fall back to 128. Change the request for workers of newly accepted searches using `update_analysis_settings` and `regex.worker_heap_request_mib`; changing the launch environment requires a restart. A heap failure names the effective request, known source, default, floor, and maximum. A positive Node.js `--max-old-space-size` on the process that starts REA, including `NODE_OPTIONS`, overrides that request and sets the effective heap. `--max-old-space-size-percentage` takes precedence over that flag in either order. REA does not turn the percentage into a MiB, so the effective heap stays unestablished instead of the worker heap request or the absolute flag. The reported `NODE_OPTIONS` value is the process initial environment when that block can be read. A later edit to the environment is not the value Node applied, and an unreadable initial value leaves the effective heap unestablished. The launch Node options are the initial command line on Linux when that buffer still has a program entry, not a later edit to `process.execArgv`. A preload can clear that array after V8 has applied the flags. Setting `process.title` or `--title` overwrites the command line, so a buffer without a program entry leaves the effective heap unestablished. `--env-file` or `--env-file-if-exists` can supply `NODE_OPTIONS` when the initial environment has none. That file is not part of the initial environment block, so the effective heap stays unestablished instead of the worker heap request. An initial `NODE_OPTIONS` is still used, because Node does not let the file replace it. A positive `--max-heap-size`, including the underscore form and launch `NODE_OPTIONS` on Node versions that allow it, sets the total heap rather than the old generation and can be lower than the worker heap request. The effective old generation stays unestablished while that value is in effect. A zero or empty value clears it. `--experimental-config-file` or `--experimental-default-config-file` can set `nodeOptions`, including a heap percentage, from a file that is not read back. The effective heap stays unestablished when either flag is present, including when an absolute `--max-old-space-size` is also on the command line or in the recovered `NODE_OPTIONS`. Node accepts the config path as `=` or the next argument.

Single-function subprocess output and each cached source facet share a 16 MiB buffered-text capacity. Cached spans are checked before allocation; larger project-export spans remain in the local export and the error identifies the file and range. A single-function run does not by itself retain a complete project export. On the CLI, `rea function` without `--detail` returns the complete dossier inline when it fits the agent result budget and a summary when it exceeds that budget. Check `delivery.retained` to see whether the complete dossier was saved for paging. Use `--detail summary --evidence_output PATH` to save the complete dossier in a bundle, or `--detail complete` to return it all inline. The MCP default retains the dossier and returns its summary, so page the facets you need through `inspect_analysis_view`, or prefer the individual text tools for a focused question.

## Mach-O data entries

Kuna's inventory also lists Mach-O exports that are data, such as globals in `__DATA,__data`, constants in `__TEXT,__const` and `__mh_execute_header`. REA classifies each entry with the target's own section table, the same load-command facts `inspect_macho` reports, read from the leading bytes kept while the session's private copy is hashed:

- A section with `S_ATTR_PURE_INSTRUCTIONS` or `S_ATTR_SOME_INSTRUCTIONS`, or of type `S_SYMBOL_STUBS`, holds code; the entry stays.
- A lazy or non-lazy symbol-pointer section (`__got`, `__la_symbol_ptr`) holds import slots; the entry stays.
- Any other section, or the header and load commands before the first section, holds data. Listings and searches omit the entry and say how many they omitted in each region. Pseudocode, assembly, `analyze_function` and `procedure_address` refuse it by name or address, and call queries refuse its name, naming its region; call queries by exact address stay validated by Kuna's graph. `address_name` and `xrefs` still accept it.
- An address outside every section and the header stays, with a limitation saying REA cannot classify it. If the section table cannot be read, every entry stays and listings say why. Answers about one such entry, including pseudocode, assembly, `analyze_function`, `procedure_address`, call queries by name and `address_name`, carry the same limitation; code and import slots carry none.

A section's attributes are the format's declaration, not proof of what runs there, and a kept entry is not proven to be a function. ELF inventories are kept as Kuna reports them. On a Mach-O target, the first listing or lookup establishes the private copy that Kuna commands also use, once per session, even when a warm export answers it.

## Strings

`list_strings` and `search_strings` share one lazy `kuna strings --json --encoding all --min-length 5 --termination any --no-xrefs` scan of the digest-checked private input. Skipping references avoids program lifting, a call graph and a C export. REA validates the input, scan policy, every row and the total before caching any facts. Encoding, character count, byte length and terminator facts must agree; supplementary UTF-8 characters count as Unicode scalars. Malformed output is an error, not an empty search. REA parses the JSON as Kuna writes it instead of buffering it, so the scan has no fixed size: Kuna writes about 290 bytes per row, 31 MB for a 20 MB Ghostty binary and 179 MB (611k rows) for an arm64 Firefox `XUL`. Rows are validated one at a time, and the first contradiction stops Kuna. Text REA does not keep is dropped unassembled; kept text and retained rows are admitted against the REA process's live heap headroom as they arrive; a refusal is a `memory` resource constraint with `retryable: false`, and closing other targets or starting REA with a larger Node.js heap makes room. String scans use the whole-program `REA_KUNA_PROJECT_TIMEOUT_MS` deadline; `REA_KUNA_TIMEOUT_MS` applies to single-function decompilation. The parsed inventory belongs to one selected target/executable profile and expires on session close; Kuna diagnostics beyond their 8 MiB buffer are retained as a failure until close, while other failures are not cached.

Results keep exact u64 virtual addresses, decoded text, native encoding, terminator status and byte length including any terminator. Kuna scans mapped sections or segments for runs of at least five characters; unterminated fragments can include instruction bytes. `all` includes ASCII, UTF-8 and the engine's Latin-range UTF-16LE reading. Other text, including short strings, non-Latin wide text and UTF-16BE, can remain undiscovered. An empty result does not prove absence.

Use `search_strings` for the matching rows or `list_strings` with an exact address for that location. The validated inventory is sorted by numeric address and encoding. Once cached, exact-address reads use binary search and return every encoding at that address without scanning the full inventory or retaining another lookup index. Literal and regex matching run in REA, preserving the existing case and ECMAScript Unicode semantics instead of substituting Kuna's different regex dialect. Procedure and string regex queries share one worker slot per session. Input projections are materialized only after admission, so queued queries retain no per-query inventory arrays. Close cancels and drains matching. Native metadata queries also share one admission slot, including references; a failed stop retains admission until cleanup is proven.

`raw_result.strings` reports the source JSON digest/size, scanned scope, extraction policy, complete inventory count and selected count without copying unrequested text into the answer. Omit the address from `list_strings` to retrieve the complete inventory as Evidence; normal session retention and bundle export apply, including transport-capacity errors for oversized inline replies. These operations preserve their complete-result contracts and do not add paging. Function-referenced string facets in `analyze_function` remain unavailable; call `xrefs` explicitly when references to one returned string are needed.

## Bytes

`read_bytes` runs `kuna read ADDRESS --addr --bytes N --json` on the digest-checked private input. It returns the bytes the file holds at that address, up to the first byte it does not hold:

- A read stops at memory without file content, such as `.bss`, and at the end of the segment. `complete` is then false. Zeros that Kuna fills in are never returned as observed bytes.
- Pointers that the loader relocates show their target, as in Ghidra's memory view. Import slots show the file's bytes, because their addresses are only known at run time.
- An address outside every segment returns no bytes.

`raw_result.bytes` gives the file offset of each returned range, why the read stopped, and every loader slot it touches with the slot's original file bytes. If Kuna could not read all of the image's fixup metadata, the answer says so, because some pointers may then show file bytes.

Kuna loads the whole image for each run, so REA reads at least 64 KiB at a time and answers later reads in that range from memory. A run took about 2 seconds for a 7 MB executable and over a minute for a 127 MB one on a busy machine.

## Calls and references

The first call query runs `kuna decompile-graph --functions ''`, admitting no C or assembly bodies. One validated graph and forward/reverse indexes serve later call queries and existing `get_call_graph` / `trace_call_path` workflows. Numeric u64 addresses are parsed from their original JSON tokens. Only `call` edges become callers/callees; jumps and data references retain their distinct meaning. Graph counts, edge endpoints and ordering are validated before any relationship is returned. A forwarding address may be an instruction inside a function, so it is retained separately and never promoted to a function node or call edge. Reported indirect calls make affected relationship coverage partial; no target is invented for them.

`xrefs` runs native `xrefs --to ADDRESS --json` on demand. Kuna unifies forwarding aliases and suppresses edges internal to their class; REA filters to the requested address and records the excluded-row count. Duplicate source sites appear once. An empty result cannot establish the absence of references. Addresses are explicit u64 values or exact, unambiguous procedure names; Kuna has no cursor.

REA parses the graph as Kuna writes it, like the string scan, so the graph has no fixed size: a 53 MB Raycast binary produces 157 MB (180k functions, 773k edges), which REA retains in about 93 MB after a whole-program walk of about a minute. Unrequested bodies are refused before any of their text is assembled, and edges are indexed as they arrive, so retained rows and their indexes are admitted against live heap headroom. Xref JSON admits at most 16 MiB before parsing. Output or Kuna diagnostics beyond a buffer are reported as a `memory` resource constraint with `retryable: false`, because the same target and executable produce the same output. The session remembers such a graph failure, so later call queries fail at once instead of repeating the whole-program walk. The graph is cached for the selected target and executable profile within one session. Xref reuse is an LRU charged by source bytes plus metadata, limited to 16 MiB and 128 entries; at most eight distinct native xref queries may be pending. Reference commands run one at a time per session and share the provider's foreground budget with single-function decompiles. An unproven process stop retains its admission slots until cleanup succeeds. Concurrent callers share work, individual cancellation releases only that waiter, and the last departing waiter cancels its producer and receives any unproven cleanup. Session close aborts and drains producers, releases parsed caches and retries any retained process/file cleanup.

Evidence includes only selected addresses or dossier neighbors, the producing JSON's SHA-256/byte count, coverage and relevant function facts; unrequested program-wide JSON and instruction text are omitted. Reference caches are in memory and expire on close: a fresh CLI process or MCP server rebuilds them. A first call query therefore costs a whole-program reference walk even when a C export is warm. These operations do not establish full Ghidra/IDA feature parity.

Failures from shared installation or inventory work identify the operation the
caller requested. `diagnostics.producer_operation` retains the internal producer
name when it differs. Caller-specific failures keep the producer's typed outcome,
captured output, partial facts and live cleanup dependencies; cleanup retry
updates every projection rather than preserving an independent stale marker.
Installation acquisition is shared, with independently cancellable caller waits.
The final departing caller stops the probe and joins its cleanup; session close
also stops and joins acquisition. A cleanly cancelled acquisition can be retried,
while a retained cleanup failure blocks replacement until its owner is closed.
Shared string and reference queries preserve caller cancellation reasons and
join the final departing caller's command cleanup. A command cleanup error keeps
its typed primary failure and captured output. Its live resource list follows
both process and workspace ownership: proving process exit does not prove that
the private workspace was removed, and retry updates earlier caller errors.
If workspace setup fails, an unsuccessful rollback retains the original target
or read failure together with its cleanup owner. Cancellation during input
copying keeps the caller's reason; a physical read or write failure keeps its
own diagnosis if cancellation follows. Failed copy-file cleanup retains the
private workspace, and `close_binary` retries its remaining file owners before
removing it. Replacement stays blocked until that rollback is resolved; a clean
rollback permits another setup attempt.

## Provenance and limitations

- For arm64 Mach-O, `procedure_pseudo_code` with `analysis: "call_destination"` or `rea decompile --analysis call_destination` accepts an exact hexadecimal address outside the procedure inventory. REA requires file-backed executable section bytes and an exact direct call from a procedure Kuna already reports. The Evidence includes the call site and the incoming-reference reply digest. The body comes from a standalone Kuna run and does not establish function boundaries or add an inventory or project-export entry. If the call cannot be established, REA refuses the attempt. The mode is advertised as `call_destination_decompile` in `binary_session`.
- If a completed project export reports a failed function, `procedure_pseudo_code` with `analysis: "independent_fresh"` or `rea decompile --analysis independent_fresh` requests a new single-function attempt. It bypasses the project result and prior single-function and snapshot results; it does not replace the original observation. On a cold session it obtains an inventory without starting a project export. The independent attempt can use different analysis context and may also fail. Identical results can share an Evidence ID because Evidence is content-addressed.
- Addresses and bytes are Kuna's observations of the image. Procedure entries and extents are its derivations: extents are upper bounds clipped at the next entry, and Kuna can split one function at an entry its own analysis infers. Pseudocode is its reconstruction, never original source.
- Pseudocode and assembly are exact Kuna text; text from Kuna and from another provider is not comparable as equal or different.
- Results are re-read rather than replayed from REA's analysis snapshots, because a cold answer can differ from the export's.

## Cache ownership

REA writes Kuna's exports only inside `REA_KUNA_CACHE_DIR`:

- `projects/<key>/` holds published, immutable exports with a manifest of file digests.
- `staging/` holds active builds and builds with pending process or file cleanup.
- `trash/` holds retired builds and evicted exports awaiting removal.
- `home/` is Kuna's HOME.

The cache key includes the selected launcher and resolved executable paths, plus
the target's native basename: that name determines the export filenames and
appears in generated source. The key and manifest also name the REA release
that wrote the entry, and REA accepts only entries from its own release. Exports
from other releases are rebuilt on demand and retired through normal owned-cache cleanup;
no manual deletion or migration is needed. Manifests must name the producer's
exact flat file layout, with matching basenames and producing inputs. Replaced
entry, project or manifest symlinks are refused before their targets are read;
an unverified `projects/` parent grants no removal authority. Warm reuse checks
the manifest's file identity as well as the export files. These refusal and
migration cases are verified with controlled Kuna-format exports; they do not
establish behavior of an independently installed Kuna release.

Builds publish by one rename, so a reader sees a complete export or none. If
later staging retirement fails, the typed cleanup error retains the completed
export's key, directory and manifest in `published_export`. The session adopts
that verified project; later queries reuse its immutable files while
`project_export.cleanup_incomplete` reports the retained owner's live state.
`close_binary` retries only the remaining cleanup, and a successful retry
resolves prior cleanup errors. A failed export followed by failed staging
cleanup retains both failures; it does not invent a publication receipt.

A session keeps the export it uses from eviction only within its own REA
process. If another REA process sharing the cache evicts it, the session
rebuilds it; meanwhile pseudocode falls back to single-function runs. A
damaged or edited export is removed and rebuilt. REA retains the file state
verified with each digest, checks it before warm-cache reuse, and checks open
descriptors before and after reading text. Assembly indexes are checked
against the same state; a changed file makes the whole report retry rather
than mixing facets from different exports.

Staging moves to `trash/` for removal only after REA proves its Kuna process
stopped and releases its copy-file handles. Staging of a process it cannot
prove stopped is never swept; REA keeps it owned, retries the stop on
`close_binary`, and reports it until the stop is proven; that MCP error names
the same-connection retry as `recovery.kind=retry_cleanup` ([retained cleanup
retry](reference/mcp-contracts.md#retained-cleanup-retry)). Failed file
removal also stays bound to its export and is retried by `close_binary`;
closing does not report success while that cleanup remains. `rea doctor
--provider kuna` reports the cache directory without creating it.

## Verify with a real Kuna

```bash
REA_KUNA_COMMAND=/absolute/path/to/kuna npm run verify:kuna
# Compare with Ghidra on caller-built binaries
REA_KUNA_COMMAND=/absolute/path/to/kuna GHIDRA_INSTALL_DIR=/absolute/path/to/ghidra \
  npm run verify:kuna -- --targets DIR --functions inflate,crc32 --compare-ghidra
```

The lane compiles a small source-owned fixture with the host C compiler and verifies the MCP workflow end to end. `--targets DIR --functions a,b` adds caller-built binaries. `--compare-ghidra` (with `GHIDRA_INSTALL_DIR`) runs those same functions through Ghidra; it requires `--targets` and `--functions` and refuses empty matrices or requested function names missing from every target. The report lists examined caller binaries and their matching requested symbols, including inputs omitted from analysis. See [testing](testing-lanes.md#kuna-lane) for coverage.

Failed runs also report process-lineage evidence and exit unsuccessfully. If provider or transport cleanup is unconfirmed, the report says `cleanup: "incomplete"` and records `retained_workspace`; that directory is preserved for investigation and cleanup retries.

Doctor reports an invalid Kuna cache, job count, or timeout setting with that
setting's correction. Cache size and job count stay with the process that
started them. The two timeouts can be changed at runtime with
`update_analysis_settings`. These configuration rejections do not require
replacing the selected Kuna executable.
