# Reverse-engineering tool integrations

REA can call caller-supplied GNU objdump, GDB, and Rizin installations. REA does not install or update these tools. Static objdump/Rizin workflows, including the Rizin suite commands and Rizin deep analysis, use the same services from CLI and MCP. GDB's persistent MCP sessions and ephemeral CLI command are available only on Linux. Persistent debugger sessions exist only for the lifetime of the REA MCP server process.

In a shared MCP server, unrestricted Rizin and Cutter commands, GDB console
commands, Rizin debugger start/close, and GDB debugger close retire any active
binary analysis session after the operation. This prevents a fresh analysis
provider from being rebound automatically while command effects may still be
writing. After the command and any background writers have stopped, call
`open_binary` explicitly before continuing analysis. A successful command
response alone does not prove that background writers have stopped. An active
Ghidra analysis session must be closed explicitly before an external mutation
can run.

## GNU objdump

REA sends GNU-style arguments to the selected command but does not verify its
implementation or version. Evidence identifies the command profile as
`objdump.command` and retains the selected executable; it does not claim that
the executable is GNU objdump. Other implementations may accept some commands
while differing in supported options and output.

`inspect_with_objdump` and `rea inspect-with-objdump` capture stdout and stderr as Evidence.

With `detail` omitted, the CLI and a retaining MCP session that offers `inspect_analysis_view` return complete Evidence inline when it fits the [agent result budget](reference/limits-and-recovery.md#agent-result-budget); an over-budget result returns a retained summary when it fits. If the summary also exceeds the budget or cannot be retained, a retaining MCP session returns `resource_constraint` and keeps the complete Evidence; follow `details.reported_limits.agent_budget.next` to page it. The CLI returns delivery facts when the complete result exceeds the budget.
It includes a summary when that summary fits. Follow `delivery.next` when a
copy was saved. When no copy was saved, use `delivery.rerun.complete` to
request inline Evidence or `delivery.rerun.retained` with a new
`--evidence_output` path.

Other MCP sessions return complete Evidence within the transport limit, and `detail: "complete"` requests full inline Evidence within that limit. `detail: "summary"` retains the complete output and returns one command observation summary, whose `normalized_result.parent_evidence_id` names the retained record for later `inspect_analysis_view` or export; on the CLI it requires `--evidence_output PATH`. The summary keeps the completion facts and reports `available_counts` of stdout and stderr UTF-16 code units instead of the text.

Artifact inspection Evidence records SHA-256 digests before and after the provider call and whether those observed digests differ; this cannot prove the exact bytes consumed if the artifact changes during execution. Choose one artifact operation: `file_headers`, `section_headers`, `symbols`, `relocations`, `dwarf`, `disassemble`, or `disassemble_all`. `disassemble` maps to `-d`; `disassemble_all` maps to `-D` and has different symbol-boundary semantics. The pathless `inspect_with_objdump {"operation":"architectures"}` MCP call or `rea list-objdump-architectures` CLI command maps to `-i` and produces subjectless Evidence containing the selected command’s output, not a guarantee that any target is supported. GNU objdump uses this option to list its compiled-in BFD targets.

Failure to launch the selected executable reports provider unavailability, the
configured command and the host error under `boundary: "provider-launch"`.
Recovery concerns `REA_OBJDUMP_COMMAND`, PATH and execution permission, including
for target-free architecture listing. In MCP discovery (`binary_session`), an
unprobed executable is reported available; observing a launch failure marks the
operation unavailable with its remediation until a later dispatched request
succeeds. Artifact admission keeps separate input
and filesystem-read diagnostics. Invalid operation/selector combinations retain
their rejected fields in input issues before artifact reads or provider launch.

For DWARF, REA does not follow local debug links by default. Set `follow_debug_links` to `true` to pass `-WK`; external debug-file identities are not bound to Evidence when following links is enabled. The CLI flag is `--follow-debug-links`; `--no-follow-debug-links` or `--follow-debug-links=false` keeps the default. A separate `true` or `false` word after the flag is not its value. REA clears `DEBUGINFOD_URLS` in the objdump child environment to disable debuginfod network access on GNU binutils versions that do not support `-WE`. The complete raw output is authoritative; REA does not normalize it into a version-independent disassembly schema.

For a known native symbol, use `operation: "disassemble", symbol: "my_function"` in MCP or `--symbol my_function` in CLI. REA passes `--disassemble=my_function` to objdump before collecting output, rather than producing the whole disassembly and filtering it afterward. Omit `symbol` to keep full code-section disassembly. Other operations reject this selector. Use a nonempty, NUL-free name with well-formed Unicode; unsupported values are rejected before reading the artifact or starting objdump. Symbol names are passed unchanged; matching, versioned symbols, aliases and the end of the disassembly follow the selected executable's semantics. Evidence records the selector and actual arguments. An empty match does not establish artifact-wide absence, and the selected observation does not contain the omitted disassembly; request the complete operation when needed.

```sh
rea inspect-with-objdump ./program disassemble
rea inspect-with-objdump ./program disassemble --symbol my_function
rea inspect-with-objdump ./program dwarf
rea inspect-with-objdump ./program dwarf --follow-debug-links
```

Captured stdout and stderr share `max_output_bytes` (CLI: `--max-output-bytes`), default 16777216 bytes (16 MiB). Select an integer from 1 to 44651859 bytes. The maximum leaves room for worst-case JSON escaping of both Evidence output mirrors under Node's single-string ceiling. The selected budget applies on the next call without a restart; `output_budget_bytes` reports it and `output_budget_source` distinguishes a default from an explicit request. On exhaustion REA retains a prefix, requests provider termination, marks `output_truncated` with unknown completion, and records the budget as `output_limit`, a `max_output_bytes` parameter control (the CLI `--full-output` envelope names its option in `meta.cli_controls`). Narrow or page the native command, or raise the selected budget. Verify command effects and outstanding cleanup before deciding whether repeating it is safe. Client deadlines and receive buffers remain separate. Concurrent one-shot captures reserve their selected budgets within a 128 MiB aggregate admission and eight-operation capacity; wait for active work or select a smaller output budget when that capacity is occupied.

`inspect_with_objdump`, `rea list-objdump-architectures`, and one-shot `execute_rizin_command` accept `command_timeout_ms` (CLI: `--command-timeout-ms`). Omitted means 120000. The integer range is 1 to 2147483647. Target preflight shares one budget across stat and digest. The one-shot command receives that budget again. It applies on the next call; no restart is required. It does not raise the separately selected `max_output_bytes`, a Ghidra or Hopper startup deadline, or a debugger session deadline.

## GDB

Persistent GDB sessions, including the MCP workflow and one-shot `rea debug-with-gdb` CLI, are available only on Linux. REA verifies a live inferior's output descriptors through `/proc` before detaching it; it does not claim equivalent descriptor verification on macOS. Windows is also unsupported because owned Job Object cleanup can terminate debugger inferiors. On supported Linux hosts, `start_gdb_session`, `gdb_console`, `gdb_session_status`, and `close_gdb_session` manage a persistent GDB/MI session in MCP. The one-shot CLI requires a caller-selected durable TTY: `rea debug-with-gdb --inferior-tty /dev/pts/7 --executable ./program 'info files'`. The TTY must remain available after GDB exits so a detached inferior can continue writing. MCP starts GDB with `--nx --quiet --interpreter=mi3`, retries protocol initialization with MI2 when applicable and cleanup succeeds, waits for its prompt, and disables auto-loading. Optional `executable` hashes and loads an initial local file without running it; readiness requires a confirmed load. A refused load is not repeated with MI2. Pass optional `inferior_tty` to select the terminal that future inferior runs use; REA configures it before the session becomes ready and checks the exact value with GDB/MI. `gdb_session_status` reports the selected path, whether REA still considers the configuration verified, and whether invalid UTF-8 has been observed in MI bytes (`mi_invalid_utf8`) or stderr (`stderr_invalid_utf8`). Commands that can change the inferior TTY or redirect a run revoke that verification permanently for the session, so close retains GDB ownership if a live inferior remains. The complete built-in inspections `show inferior-tty` and `help inferior-tty` preserve verification; compound commands still use the conservative mutation checks. Closing a session with one live inferior and a verified TTY automatically detaches the target, which can resume execution; MCP clients receive destructive-operation annotations for this behavior. In a persistent session the console remains unrestricted and can run shell commands, change target state, access files, and use network in the REA process user's security context. The one-shot CLI expands recognized built-in aliases and checks the command before starting GDB. It refuses commands that may change the inferior TTY or output route, that start with a prefix of `source`, `define`, `alias` or `python-interactive`, or that contain `<`, `>`, `&>`, a line break or `;`. The refusal is an input error on `command` and directs the caller to the persistent session workflow. Raw MI records and console/target/log streams are returned with Evidence. Its subject names the session and its initial file selection: `{ "kind": "session", "session_kind": "gdb", "id": <session_id>, "target": <file identity or unknown> }`. Selecting `executable` binds the initial stable file hash; omission or a physical hash failure leaves the target unknown, with the failure reason retained. `parameters.launch_provenance` preserves the original and absolute startup paths. Later console loads or attaches do not rebind this initial selection or establish the current inferior's identity; command output is retained up to the configured budget (16 MiB by default) and explicitly marked when truncated. A single console, target or log record over the 16 MiB MI line limit is dropped and the command is marked truncated, while an oversized result or async record still stops the session. GDB startup waits 10000 ms with no runtime override. Each MI command defaults to 120000 ms; its deadline, command-output budget, session capacity and pending-command queue use the [shared debugger launch settings](#debugger-launch-settings). `command_timeout_ms` does not change a persistent debugger session.

A truncated GDB command capture includes `output_limits` with the exact causes
and effective maxima: `command_bytes`, `command_records`, or `mi_line_bytes`.
Only byte-budget exhaustion recommends raising
`REA_DEBUGGER_MAX_COMMAND_OUTPUT_BYTES`. The 16384-record retention ceiling and
16 MiB single-line protocol ceiling stay fixed; select a command with fewer or
smaller records when either is reached. These cause facts survive timeout,
cancellation and process-exit captures as well as successful commands.

With multiple live inferiors, or a live inferior without a verified TTY, manual
close requests an explicit disposition and keeps the session ready. Use
`gdb_console` to select and explicitly detach or terminate each remaining
inferior, then retry `close_gdb_session`. After owned cleanup has started,
console commands remain unavailable while that cleanup can be retried.

`completion_status` describes completion of the selected console command, not
termination of its inferior. After a `^running` result, REA queues a read-only
`-gdb-show mi-async` query and waits for its tokenized reply before releasing the
command's output collector. The ordered `records` include that query reply;
`mi` retains the console command's result. If raw shell stdout joins that
result without a newline, REA preserves the combined bytes as one raw record
and uses a fresh read-only query after GDB's prompt to establish completion.
It does not guess a result token inside caller output: `mi` is empty and the
original result class remains unknown. An inferior `*stopped` event or an
early compatibility prompt does not establish that an outer command file has
finished. See GDB's [MI output syntax](https://sourceware.org/gdb/current/onlinedocs/gdb.html/GDB_002fMI-Output-Syntax.html)
and [command-file semantics](https://sourceware.org/gdb/current/onlinedocs/gdb.html/Command-Files.html).

Before a normal close, REA checks for live GDB thread groups. If one remains and a durable `inferior_tty` is verified, REA asks GDB to detach it and confirms the detach before stopping the debugger. Without that sink, select and apply a disposition to each inferior through `gdb_console` (for example, detach or kill as appropriate), then retry close. REA never infers target ownership from a PID or path. When the MCP server shuts down, REA terminates only its directly owned GDB process after confirming no inferior or a sink-backed detach; otherwise it retains the process and its output streams for retry.

```text
start_gdb_session {"inferior_tty":"/dev/pts/7"}
gdb_console {"session_id":"…","command":"file ./program"}
gdb_console {"session_id":"…","command":"info files"}
gdb_session_status {"session_id":"…"}
close_gdb_session {"session_id":"…"}
```

To read code that exists only in the running process, such as code the program
writes into memory while it runs, stop the inferior once that code is present and
save the range with GDB's `dump binary memory` to an absolute path. Start the
range at the code you want to read, then open the saved file in Ghidra with
`open_binary`, `provider_id: "ghidra"`, `format: "raw-binary"`, the CPU
`architecture` and the range start as `entry_point`, which maps file offset 0 to
that address. Hopper and IDA do not open raw-binary targets; see
[headerless raw-binary analysis](providers/raw-binary.md):

```text
gdb_console {"session_id":"…","command":"break decode_done"}
gdb_console {"session_id":"…","command":"run"}
gdb_console {"session_id":"…","command":"dump binary memory /tmp/region.bin 0x700000000000 0x700000001000"}
gdb_console {"session_id":"…","command":"kill"}
close_gdb_session {"session_id":"…"}
open_binary {"path":"/tmp/region.bin","format":"raw-binary","architecture":"x86_64","entry_point":"0x700000000000","provider_id":"ghidra"}
```

The opened file is identified by its own SHA-256; it does not record which
process or moment its bytes came from, so keep the `gdb_console` Evidence of the
dump with your findings. The file holds only the saved range: references to
addresses outside it have no bytes behind them.

### Retained GDB console results

`gdb_console` is an [agent-budget operation](reference/limits-and-recovery.md#agent-result-budget).
With `detail` omitted, MCP returns complete ordered MI, console, target and
log Evidence inline when it fits the agent result budget (32768 bytes by
default). If the complete result exceeds the budget and the session can retain
Evidence, MCP returns a retained summary when it fits. If the summary also
exceeds the budget, MCP returns `resource_constraint` and keeps the complete
Evidence. Follow `details.reported_limits.agent_budget.next` to page the
captured result.

For the original call, `detail: "complete"` requests complete inline Evidence
within the MCP response limit. Without retention, omitted detail delivers the
complete result, and an explicit summary request is refused before the command
runs.

`detail: "summary"` retains the complete command Evidence and returns
completion facts, the ordered non-stream MI `records`, and `available_counts`.
Read the console, target and log text from the retained parent. The parent ID is
in `normalized_result.parent_evidence_id` for an explicit summary or
`summary.normalized_result.parent_evidence_id` for an omitted-detail summary.
Use `delivery.next` when present or query `inspect_analysis_view` with that ID
to read the captured output without repeating the command:

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "<parent evidence ID>"
  },
  "view": { "kind": "evidence-json" },
  "retain_page": false
}
```

The retained observation describes the captured command. Reading it leaves
the debug session paused or running in its current state.

## Rizin

### Rizin suite tools

`inspect_with_rz_bin`, `execute_rz_asm`, `execute_rz_hash`, `inspect_with_rz_find`, `compare_with_rz_diff`, `inspect_with_rz_sign`, `convert_with_rz_ax`, `generate_with_rz_gg`, `run_with_rz_run`, `archive_with_rz_ar`, `inspect_with_rizin` and `analyze_function_with_rizin` run the installed Rizin 0.9.1 suite through fixed argument builders. REA does not accept arbitrary command text for these tools except `compare_with_rz_diff`'s `command_a` and `command_b`, which pass Rizin commands to `rz-diff` for the `command` comparison; every other tool takes typed input and passes it as separate process arguments. Every tool resolves its executable from `REA_RIZIN_COMMAND`: the `rz-*` tools use the `rizin` executable's directory with the tool's own name, and `inspect_with_rizin` and `analyze_function_with_rizin` run the selected command directly. When `REA_RIZIN_COMMAND` is unset, REA uses `rizin` and the `rz-*` tools from `PATH`. Values are executable names or paths passed directly to process spawning, not shell command lines. The tools run with the REA process user's security context and may read or write files, access the network, or execute a target program.

`inspect_with_rz_bin` reads binary metadata with `rz-bin`: file information, headers, sections, segments, symbols, imports, exports, relocations, strings, classes, libraries, entrypoints, sub-binaries, version information or the aggregate view. `headers` and `all` return text because Rizin 0.9.1 aborts in their JSON mode. `execute_rz_asm` assembles or disassembles with `rz-asm`, with caller-selected arch, bits, CPU, endianness, syntax, address and disassembly mode. `execute_rz_hash` hashes a file, a block sequence or a string with caller-selected algorithms; REA returns `rz-hash`'s JSON unchanged instead of recomputing digests. `luhn` is only valid as the single algorithm of a string hash, where rz-hash requires its string input mode. `inspect_with_rz_find` searches with `rz-find` using string, wide-string, hexadecimal or magic search modes; regex searches are rejected because Rizin 0.9.1's `rz-find` regex mode returns no hits, and pattern searches accept optional start and end addresses. `compare_with_rz_diff` compares two local artifacts by bytes, lines, functions, classes, commands, entries, fields, graphs, imports, libraries, sections, strings or symbols; `analyze` defaults to true, which lets `rz-diff` run analysis before comparing.

`inspect_with_rz_sign` dumps a FLIRT signature with `rz-sign -d`, converts one with `-c`, or generates one from a binary with `-o`; conversion and generation write the caller-selected `output_path` and the Evidence covers the command output, not the written file. `convert_with_rz_ax` converts between raw bytes and hexadecimal, Base64 text, integers, ASCII tables and unit values with `rz-ax`; `integer` accepts an output base of 2, 3, 8, 10 or 16, the only bases Rizin 0.9.1 supports, and parses the input value in its own notation rather than converting from that base. `generate_with_rz_gg` assembles a `.s` or `.asm` source file (the only suffixes Rizin 0.9.1 reads as assembly) or accepts pre-assembled hexadecimal bytes and emits shellcode with `rz-gg`; omitting `output_format` returns hexadecimal text, while `c`, `python` and `javascript` select text formats. `run_with_rz_run` launches a program through `rz-run` with caller-supplied directives and arguments; `program` accepts a local executable path or a bare name that `rz-run` resolves through `PATH`. It executes the selected program, can write files and access the network, and its Evidence describes the launch rather than the program's later effects. `archive_with_rz_ar` lists or extracts members of an archive with `rz-ar`; `members` narrows either operation and extraction requires an existing output directory. `rz-ar` expects a GNU/ar-compatible archive and rejects an archive written by the macOS BSD `ar` tool.

`inspect_with_rizin` runs one of a fixed set of read-only Rizin inspection commands chosen by `operation`; `analyze_function_with_rizin` runs `aaa`, seeks to the caller-selected function, and collects `afij`, `pdfj`, `axtj` and `axfj` in one Rizin invocation. Neither tool accepts a raw Rizin command. Each suite call records the selected executable path and the complete argument list in its Evidence parameters; when REA can read the executable's hash and version banner, those are recorded too, and a hashing or version-probe failure is recorded as a limitation with an assumed identity. The command timeout applies per call with the same `command_timeout_ms` setting as `execute_rizin_command`; output admission uses `max_output_bytes`. A completed process's exit status does not by itself prove that the underlying tool accepted every input.

### Rizin deep analysis and sessions

REA registers the installed Rizin 0.9.1 as a deep analysis provider. `inspect_with_rizin` and `analyze_function_with_rizin` are fixed one-shot suite commands; the deep provider additionally supports the analysis operations listed by `list_procedures`, `list_strings`, `procedure_info`, `procedure_assembly`, `procedure_callers`, `procedure_callees`,
`read_function_instructions`, `xrefs`, `search_procedures`, `search_strings`,
`search_bytes`, `search_instructions`, `read_bytes`, `address_name`,
`address_to_file_offset`, `inspect_native_instruction`,
`inspect_native_load_image`, `inspect_native_data_type`, `analyze_function`, and
the annotation/type-definition operations. REA starts Rizin with `-N -0 -e scr.color=0`, runs `aaa` before the first analysis operation, and keeps the engine's own analysis facts. Rizin 0.9.1 has no built-in C decompiler: `procedure_pseudo_code` and the pseudocode facet of `analyze_function` use `pdg` (rz-ghidra) or `pdd` (jsdec) when the matching core plugin is installed, otherwise they return RzIL lifted intermediate representation from `plf` with `pseudocode_representation` and a limitation stating that it is not C or original source; use the Ghidra provider when C-like decompilation is required. `inspect_native_data_type` resolves a named type; address-linked type inspection is not implemented in this build. `search_instructions` searches instructions inside analyzed functions by mnemonic (literal or regex) and operand text over the whole program, explicit start/end bounds or one procedure and does not accept scalar filters; instructions outside analyzed functions are not searched, and operand text matches rizin's opcode operand strings. Instruction inspection reports flow type, xref addresses and operand tokens from rizin's opex operand descriptors, but not memory addressing modes or read/write/indirect/computed reference flags. Address selectors accept a hexadecimal address or an analyzed rizin flag name; `list_names` merges rizin's symbol inventory (`isj`) and flag database (`flj`), and procedures at rizin import stub addresses are reported as external thunks without a resolved thunk target. Deep analysis admits executable images and raw binaries on x86-64 and arm64 only; for raw binaries it passes the declared architecture, bitness, base and entry to Rizin and refuses raw ISA variants. It also refuses other architectures, non-executable targets and universal Mach-O slices.

`start_rizin_session`, `rizin_command`, `rizin_session_status` and `close_rizin_session` expose a persistent Rizin analysis session over MCP. A session starts with the same `-N -0` invocation, accepts single-line commands, and returns command evidence with the raw NUL-frame output in `raw_result.output` and completion flags in `normalized_result`; commands may read or write files, use the network, load plugins, or execute target code. `start_rizin_session` accepts at most 16 optional `initial_commands`, runs them inside the admission, and closes the session if one fails. A shared MCP server retires an active binary-analysis session when a Rizin command or session start/close executes; call `open_binary` again for further analysis.

The analysis session uses a 480000 ms startup and command deadline and a 16 MiB command-output budget, accepts at most 8 active sessions and 16 pending commands, and retains at most 64 recent protocol frames with a 16 KiB prefix per frame. These limits are fixed in this build; use `REA_DEBUGGER_*` only for the Rizin debugger, not for the analysis session. `rizin_session_status` reports the caller-selected and resolved launch path plus bounded recent output and stderr; later commands are not bound to the launch file's identity. `close_rizin_session` asks Rizin to quit and verifies the owned process stop; an unverified stop retains the session for retry.

`start_rizin_debug_session` and `rea debug-with-rizin` are available on Linux, macOS and Windows and refused on other hosts. REA launches the target under its own Rizin debugger with `-N -q`, colour and UTF-8 rendering off, and `dbg.exitkills=true`, so closing the session terminates the inferior; REA never signals a target by PID or path. The target shares Rizin's stdin and stdout descriptors: a target that reads stdin can consume protocol bytes or block a continue command until the command deadline stops the session, and target stdout interleaves into captured command output. Rizin commands are sent on Rizin's own stdin and each command is followed by a private `echo` marker; output is correlated through NUL-delimited frames and bounded by the configured command-output budget, the 16 MiB frame limit and the 4096-frame command limit. Crossing a command limit, a command deadline, cancellation, a lost marker, an owned stdin failure or an unexpected debugger exit stops the owned session and reports the reason through `rizin_debug_session_status`; a stopped session keeps its slot until `close_rizin_debug_session` releases it. Close writes `q!`, waits for the owned debugger process to exit, and confirms process-group cleanup; on macOS it also signals the owned process group when the debugger itself does not exit. An unconfirmed stop is retained for cleanup retry rather than reported as closed. Every command's Evidence subject names the session with an unknown target identity because launch provenance records only the original and resolved startup paths; unrestricted debugger commands can load, attach to or mutate other targets.

Persistent command Evidence for both Rizin sessions reports the target as unknown (`{ "kind": "unknown", "reason": "not-observed" }`), because later unrestricted commands can load, attach to or mutate other targets. For the analysis session, `parameters.caller_selected_path` and `parameters.resolved_path` retain the caller-selected and resolved launch paths, and a limitation records whether the launch file's digest was verified. For the debug session, `parameters.launch_provenance` retains the original and resolved startup paths. `rizin_debug_session_status.output_invalid_utf8` reports whether lossy frame decoding has been observed during the session; command Evidence sets `output_invalid_utf8` only when loss was observed in frames collected for that command, including retained partial output, so earlier startup or command frames do not mark later valid output as lossy.

Session status retains up to 64 recent protocol frames. Each history entry keeps a complete-character UTF-8 prefix of at most 16 KiB, plus a truncation marker when needed; `recent_output_truncated` reports omitted history. This history budget also accounts for replacement characters from invalid UTF-8. It does not shorten command Evidence, whose output budget defaults to 16 MiB. Rizin debug startup waits 30000 ms with no runtime override. Each command frame defaults to 120000 ms; its deadline, command-output budget, session capacity and pending-command queue use the [shared debugger launch settings](#debugger-launch-settings). The 16777216-byte frame cap and 4096-frame command cap remain fixed. Evidence names the cap that stopped the command. The one-shot `command_timeout_ms` setting does not change a debug session.

### Stopped debugger sessions

A Rizin or GDB session stops accepting commands when REA stops it, for example after an output or frame limit, a command deadline, cancellation or a protocol failure, or when the debugger process exits. REA keeps the stopped session and the first reason it observed until `close_rizin_debug_session` or `close_gdb_session` releases it, including after a retried cleanup succeeds. `rizin_debug_session_status` and `gdb_session_status` then report `state: "closed"` with that reason in `closed_reason` and its code in `closed_reason_code`: `input-stream-failure`, `output-correlation-failure`, `command-deadline`, `command-cancelled`, `server-shutdown`, `close-requested`, `process-exited` or `stopped`. A later `rizin_debug_command` or `gdb_console` on the session fails with `capability_unavailable`; `details.reason` carries the same reason and `details.diagnostics.session_stop` the same code (when that failure also left cleanup incomplete and REA reports `cleanup_incomplete`, the stopping failure and its code are under `details.diagnostics.primary_error`), and the remediation is to close the session and start a new one. A `session_id` that this server never returned, or that close already released, fails with `invalid_request` instead.

When REA cannot confirm that an owned Rizin or GDB process stopped, it keeps the session for cleanup retry and the failure carries `details.diagnostics.debugger_cleanup`: `output-unsettled`, `detach-pending`, `inferior-disposition-unverified`, `inferior-identity-unverified`, `windows-stop-unsafe`, `detach-unsupported`, `detach-timeout`, `detach-unconfirmed`, `inferior-state-unknown`, `multiple-inferiors`, `no-durable-output-sink`, `inferior-tty-changed`, `detach-failed`, `process-did-not-exit` or `stop-failed`. For example, closing a GDB session whose debugger exited before its inferior was detached or confirmed absent reports `inferior-disposition-unverified`, and a GDB session with several live inferiors reports `multiple-inferiors` when REA closes every session. The code is on the returned failure itself, including startup failures, cancellations and composed `cleanup_incomplete` results. When `rea debug-with-gdb` or `rea debug-with-rizin` cannot confirm its final cleanup, `details.diagnostics.debugger_cleanup_codes` lists the codes beside `retained_debugger_pids`.

### Debugger launch settings

GDB and Rizin share these settings in the environment that launches REA:

| Setting                                 | Default        | Accepted decimal integer |
| --------------------------------------- | -------------- | ------------------------ |
| `REA_DEBUGGER_COMMAND_DEADLINE_MS`      | 120000 ms      | 1 to 2147483647 ms       |
| `REA_DEBUGGER_MAX_COMMAND_OUTPUT_BYTES` | 16777216 bytes | 1 to 89303718 bytes      |
| `REA_DEBUGGER_MAX_SESSIONS`             | 8              | 1 to 64                  |
| `REA_DEBUGGER_MAX_PENDING_COMMANDS`     | 16             | 1 to 256                 |

Unset settings keep the defaults. Invalid values are refused when the setting
is used instead of falling back. Change the command deadline and output budget
for subsequent operations with `update_analysis_settings` using
`debugger.command_deadline_ms` and `debugger.max_command_output_bytes`. Session
and pending-command capacities require a restart. To change the launch values,
update REA's environment and restart; for MCP, edit the client registration and
restart that server.

These settings also apply to one-shot `rea debug-with-gdb` and
`rea debug-with-rizin` commands. They do not change the fixed initial-prompt
or owned-cleanup waits, Rizin's fixed frame and frame-count limits, or the
limits of `inspect_with_objdump` and `execute_rizin_command`. GDB
initialization and normal-close detach MI requests use the configured command
deadline, so a shorter selection can also time out those control commands.
Startup/detach control replies have a separate 16 MiB allowance that a smaller command-output setting
does not lower. A larger command deadline does not establish that a blocked
debugger can detach or that cleanup will succeed; retain and inspect any
`cleanup_incomplete` result before retrying.

```sh
rea debug-with-rizin ./program dr
```

`execute_rizin_command` and `rea execute-rizin-command` run one selected command against a local artifact. The one-shot profile uses `-N -q -e scr.color=0 -c`, suppressing user settings and scripts while leaving plugins available. Native terminal presentation defaults to plain text; the caller can explicitly enable colour with `e scr.color=1` in the selected command. REA preserves raw output, including literal ANSI bytes, and does not claim that command-specific JSON has one universal schema. Commands and plugins run with the REA process user's security context and may access files, the network, or perform other actions.

```sh
rea execute-rizin-command ./program iI
```

Before a one-shot command, REA resolves the selected executable through `PATH`,
hashes it, runs it with `-v` and reads the tool and version from its banner,
the first line of that output, in the form Rizin and radare2 print:
`<tool> <version>`, any build tokens, then `@ <os>-<arch>-<bits>` (for example
`rizin 0.9.1 @ darwin-arm-64`). Any other first line identifies no tool. The command then runs the same path. Evidence
records the tool and version as the provider name and version, and records the
executable path, its SHA-256 and the banner in its parameters; a banner longer
than 2,048 UTF-8 bytes is cut within that budget, between characters, and
marked by `provider_version_banner_truncated`; a cut banner identifies no tool,
since the cut could fall inside its version. The budget and the recorded banner
cover the line as printed, surrounding whitespace included; only identification
ignores that whitespace. These describe the file at that path when
REA checked it; they cannot prove the exact bytes or version executed if the
file changes before the launch, and Evidence that records them says so in a
limitation.
A different tool that accepts the same arguments, such as
radare2, still runs: its Evidence names that tool and adds a limitation. A probe
that fails, times out, prints output that is not valid UTF-8 or prints an
unrecognized banner leaves the version unknown, and the command still runs.
Evidence then keeps the provider name Rizin with `provider_identity: "assumed"`
and a limitation saying the tool itself was not identified; an identified tool
has `provider_identity: "banner"`. The probe runs before the command within
the call's `max_output_bytes` allowance, and output that the allowance cuts
identifies no tool. The
probe's exit status and output, each stream cut to 2,048 UTF-8 bytes in the
same way, are recorded in `provider_version_probe`,
where `stdout_invalid_utf8` and `stderr_invalid_utf8` mark output that was not
valid UTF-8 and so holds replacement characters, and `completion_status` is
`unknown`, as for the command, when the probe's output was not fully collected
or the probe was killed, signalled or left no exit code.
Each call's lookup, hash and probe use that call's `command_timeout_ms` budget
and cancellation; a lookup or hash that reaches the deadline ends the call
without running the command. A hash that fails for another reason, for example
on an executable that can be run but not read, leaves the version unknown
without a probe; the command still runs the path the lookup found, which
Evidence records without a SHA-256. REA probes before every command and reuses
no reading: a launcher, such as a version-manager shim, keeps its path and SHA-256
while the tool it runs changes, so only the call's own probe describes the tool
that answers. Each call therefore launches the executable twice, the probe and
then the command. If the command then fails to start, for example with `E2BIG`
because its arguments exceed the host's launch limit, the call returns no
Evidence; the error's `details.diagnostics` keep `provider`, the tool and
version, the selected `provider_executable`, and the `provider_*` parameters
above. A probe that is cancelled, or
whose cleanup is incomplete, keeps the executable path and SHA-256 there; a hash
that is cancelled or reaches the deadline keeps the executable path; and a lookup
that is cancelled or reaches the deadline keeps the path it was checking, as
`executable_lookup_candidate`. Every error from the lookup through the launch
also keeps the selected `provider_executable` and, for a call with a target, its
`artifact_path` and `artifact_sha256`.

REA reports a version only for the file it runs. The lookup moves past what every native
`PATH` search moves past: a missing file, a non-directory, a denied directory
and a file without execute permission. When it finds no executable after
moving past a denied directory or file, a launch by name fails with `EACCES`:
a limitation names the first such file, and Evidence or the launch failure
keeps it as `executable_lookup_denied_candidate`, where access must be granted.
A candidate that is not a regular file, such as a directory, is denied the same
way, since the host refuses to run it; `executable_lookup_denied_reason` is
`permission` or `not-regular-file`.
On Linux and macOS it also skips an
entry too long for the native path buffer. At any other error, such as a
symbolic link loop, a stale network file handle or an I/O error, at least one
of the searches of glibc, musl, Android and libuv stops, so the lookup stops
there. The
command then runs by name, with the version unknown, and the host's own search
decides what runs. A limitation names the file where the lookup stopped and its
error, and Evidence or the launch failure keeps them as
`executable_lookup_candidate` and `executable_lookup_code`. A found file that does not start with `ENOENT` or `EACCES`,
as when a script's interpreter is missing or not executable, is one a native
search moves past. At `ESTALE` or `ENODEV`, glibc's search moves past it and
musl's stops, so the host decides. The command then also runs as selected,
with the version unknown, and a limitation names that file. Evidence or the
launch failure keeps it as `executable_lookup_candidate`, with its error as
`executable_lookup_code` and its digest as `executable_lookup_candidate_sha256`,
without claiming that it ran. An explicitly selected path has no
later candidate, so the command runs that path, and Evidence or the launch
failure keeps its path and SHA-256. When the host refuses to inspect an
explicitly selected path (`EACCES` or `EPERM`), the command runs that path with
the version unknown. When the lookup does not accept an explicitly selected
path, for example because it lacks execute permission or its absolute spelling
is too long, the command runs the selection as written. Either way, Evidence
or the launch failure keeps the resolved path as `provider_executable_path`. A
lookup or hash stops waiting, at the deadline or on cancellation, for a `stat`,
an `access`, or a file's open, read or close that a stalled mount holds, but it
cannot cancel that work. A hash completes only after its file closes, so a
stalled close also reaches the deadline. Before the command, that deadline ends
the call. The artifact's post-run hash instead keeps the command's Evidence:
`artifact_sha256_after` is `null`, and a limitation names the deadline
(`ETIMEDOUT`) and how to raise `command_timeout_ms`. The call then returns and gives back
its place among the eight concurrent objdump and rizin operations. The work it
stopped waiting for keeps running, and holds a thread of Node's file pool,
until the mount answers. REA does not track or bound that work, and a later
call on the same path starts its own. Closing the service does not wait for
it. The process cannot exit until that work returns, even through
`process.exit()`, because Node joins its pool threads at exit. A CLI command
therefore prints its result and then stays alive until the mount answers.

Rizin exits with status 0 even when its shell refuses a statement, so the exit code does not show whether the command ran. Rizin 0.6 through 0.9.1 log one of four stderr lines for such a refusal: `ERROR: Command '…' does not exist.`, ``ERROR: Wrong number of arguments passed to `…`…``, `ERROR: core: Error while executing command: …` (an invalid statement), or `ERROR: core: Error while parsing command: …`. Rizin then skips the refused statement and every later one in the command. When the completed process's stderr contains one of these lines, REA reports `completion_status: "rejected"`, a `refusal` record (`reason`: `unknown_command`, `wrong_argument_count`, `invalid_statement` or `parse_failure`; `command`: the command the line names, or null; `line`: the exact stderr line), and a limitation naming the refusal. stdout then holds only the output of earlier statements, so empty stdout is not an empty result. Other `ERROR:` lines, such as `ERROR: Cannot find function at …`, come from commands that ran; REA keeps them in stderr and reports `complete`. A command that lowers `log.level` or redirects stderr hides refusals from REA.

Captured stdout and stderr use the same `max_output_bytes` (CLI: `--max-output-bytes`) admission and recovery described above, default 16 MiB. One-shot commands independently use `command_timeout_ms`. Raising output admission cannot recover an earlier capture; command effects and cleanup must be checked before another invocation. A typed failure's `captured_output` marks a stream that held invalid UTF-8 with `stdout_invalid_utf8` or `stderr_invalid_utf8`.

### Decoder and map inputs

Four optional inputs select how Rizin decodes the artifact and where it maps
it. REA passes each one to Rizin before the artifact path:

| Input          | CLI option       | Rizin argument | Example              |
| -------------- | ---------------- | -------------- | -------------------- |
| `asm_arch`     | `--asm-arch`     | `-a`           | `arm`, `x86`, `6502` |
| `asm_bits`     | `--asm-bits`     | `-b`           | `16` for Thumb       |
| `asm_cpu`      | `--asm-cpu`      | `-e asm.cpu=`  | `cortexm`            |
| `base_address` | `--base-address` | `-n -m`        | `0x08000000`         |

Rizin 0.9.1 refuses `-e asm.arch=` and `-e asm.bits=` at startup, and Rizin
0.7.4 accepts them, so REA uses `-a` and `-b`, which both accept. Rizin applies
`-e` settings after `-a` and `-b`, so `asm_cpu` applies to the selected arch.

`base_address` is the address of file offset 0, as in REA's raw-binary inputs.
REA passes it as `-m` together with `-n`, so Rizin maps the whole file there as
a raw image and loads no format information, such as sections, symbols or an
entry point, even from an ELF file. Without `-n`, a Rizin format loader can
claim a raw image and give wrong reads with no error. In Rizin 0.9.1 the AVR
loader turns `io.va` off, so every read at the mapped address returns `0xff`.
In Rizin 0.7.4 and 0.9.1 the BIOS loader maps the file at another address.
A loader can also claim a raw image that you open with only `asm_*` inputs, so
pass `base_address`, `0x0` if the image has no known address. Evidence records
each input and the complete argument list.

With `-n`, Rizin has no headers to read, so arch, bits and byte order stay at
its defaults unless the call selects them. A Thumb image opened with only
`base_address` decodes as plausible AArch64 on an arm64 host. Pass `asm_arch`
and `asm_bits` with `base_address`, and for a big-endian image start the command
with `e cfg.bigendian=true`.

REA checks the spelling of names and addresses, and the set of widths. Arch and
CPU names contain letters, digits, `_`, `.`, `+` and `-`, and start with a
letter or a digit. `asm_bits` is 4, 8, 16, 32 or 64. `base_address` is `0x`
followed by 1 to 16 hexadecimal digits. Rizin owns the names, and its builds
differ: for example, the Homebrew build of Rizin 0.9.1 has no `xtensa` or
`riscv` plugin, while the official static Linux build of Rizin 0.7.4 has both.
The commands `e asm.arch=?` and `e asm.cpu=?` list what the installed Rizin
supports, `La` lists each arch plugin with its widths, and `e asm.bits=?` lists
the widths of the selected arch. To use another build, set `REA_RIZIN_COMMAND`.

In the Homebrew build of Rizin 0.9.1, each of the 63 arch plugins declares its
widths from 4, 8, 16, 32 and 64. Only `i4004` declares 4, and Rizin selects it
only with `asm_bits` 4. Rizin applies any `-b` value that shares a bit with a
declared width. On ARM, Rizin 0.9.1 accepts 17 or 48, `e asm.bits` echoes the
value, and Thumb code decodes as ARM32, with no message and exit status 0. The
70 arch plugins of the official static Linux build of Rizin 0.7.4 also declare
only these widths, and its source has the same check, but the 17 and 48 case
was not run on 0.7.4. REA therefore accepts only the five widths.

When Rizin cannot apply an arch or bits value, it uses another value and exits
with status 0. For an arch plugin that it does not have, Rizin 0.9.1 keeps its
default arch and reports the value on stderr. For one of the five widths that
the selected plugin does not declare, such as 8 for `arm`, Rizin 0.9.1 keeps
its default width and reports the value on stderr. In an earlier check, Rizin
0.7.4 reported an unknown arch on stderr, but for `arm` it used 16 bits instead
of 8 without a message. Both accept any `asm.cpu` value, and `e asm.cpu` then
echoes it, so compare it with `e asm.cpu=?`, which lists the CPUs of the
selected arch. The `e asm.*`
commands show Rizin's settings, not how it decodes, so Evidence states that REA
does not confirm the decoder that Rizin used. To check the settings and the
map, start the command with
`e asm.arch; e asm.bits; e asm.cpu; e cfg.bigendian; oml`, and to check the
decoder, disassemble bytes whose decoding you know.

This call reads a Cortex-M flash dump at its address, in Thumb state:

```sh
rea execute-rizin-command ./flash.bin "e asm.arch; e asm.bits; oml; pxw 8 @ 0x08000000" --asm-arch arm --asm-bits 16 --asm-cpu cortexm --base-address 0x08000000
```

Through MCP, the same call is:

```json
{
  "path": "/firmware/flash.bin",
  "command": "e asm.arch; e asm.bits; oml; pxw 8 @ 0x08000000",
  "asm_arch": "arm",
  "asm_bits": 16,
  "asm_cpu": "cortexm",
  "base_address": "0x08000000"
}
```

`pxw 8` prints the initial stack pointer and the Reset vector. The Reset vector
is a Thumb address with its low bit set. Disassemble the handler at the even
address, for example `pd 16 @ 0x08000108` for a Reset vector of `0x08000109`.

### Multi-segment ESP images

An app or bootloader image of the ESP32 family (the ESP32, ESP32-S, ESP32-C,
ESP32-H and ESP32-P series) starts with the magic byte `0xE9` and holds several
segments. ESP8266 images use a different header, and this recipe does not
cover them. Each segment loads at its own address, so one `base_address` cannot
map the image. Instead, remove the default map and add one `om` map for each
segment, in the same command:

1. Find the load address and the length of each segment, and the file offset
   of its data. The image header is 24 bytes. Each segment starts with an
   8-byte header that holds the load address and the data length, both 32-bit
   little-endian, and its data follows. So the data of the first segment
   starts at file offset `0x20`, and each later segment header follows the
   data of the segment before it. `esptool image-info` lists the same
   segments; esptool v4 spells it `image_info --version 2`. Its `File offs`
   column is the offset of the 8-byte segment header, so the data starts 8
   bytes later. A padding segment carries no code or data, and you can skip
   it.
2. Start the command with `e io.va=true`. Reads use the maps only while
   `io.va` is on, and a Rizin format loader can turn it off.
3. Rizin opens the image as file descriptor 3, which `ol` shows. For each
   segment, add this map, with `r-x` for code and `r--` for data:
   `om 3 <load address> <length> <data offset> <permissions> <name>`. A map
   cannot have more permissions than the opened file, which is read-only.
4. Select the decoder with `asm_arch` and set `asm_bits` to 32. ESP32, ESP32-S2
   and ESP32-S3 use Xtensa. The ESP32-C and ESP32-H series and ESP32-P4 use
   RISC-V. Use the plugin name that `e asm.arch=?` lists for the installed
   Rizin.

For example, for an image with an IRAM segment of 8 bytes at `0x40080000` and
a DRAM segment of 16 bytes at `0x3ffb0000`:

```sh
rea execute-rizin-command ./app.bin "e io.va=true; om-*; om 3 0x40080000 0x8 0x20 r-x iram0; om 3 0x3ffb0000 0x10 0x30 r-- dram0; oml; pd 4 @ 0x40080000" --asm-arch xtensa --asm-bits 32
```

`om-*` removes the maps that Rizin made when it opened the file, such as the
default map of the whole file at address 0. The entry address is the 32-bit
little-endian value at file offset 4.

## Cutter bridge

Cutter commands use the local REA Python bridge and authenticated loopback messages.
Discovery reads the session descriptors that the plugin publishes in the bridge
directory. Set `REA_CUTTER_BRIDGE_DIR` in both REA's environment and the environment
that starts Cutter to select a custom directory. Both expand `~` and `~/` paths
against the current user's home, including `~\` paths on Windows. By default,
they use `%LOCALAPPDATA%\REA\CutterBridge` on Windows when `LOCALAPPDATA` is set,
and `~/.cache/rea/cutter-bridge` otherwise. The two processes must resolve the
same directory for discovery to find the published sessions.

REA's npm package includes the plugin as `bridge/cutter/rea_bridge.py`. Use the
copy from the REA version you run (`rea --version`, or the version in an
`npx rea-agents@<version>` registration). An `npx` installation keeps that
package in npm's cache rather than a stable folder, so take the file from the
published package of the same version instead (in Windows PowerShell, use
`npm.cmd`):

```sh
npm pack rea-agents@<version>
tar -xzf rea-agents-<version>.tgz package/bridge/cutter/rea_bridge.py
```

Copy the extracted `package/bridge/cutter/rea_bridge.py` into the `python`
subdirectory of Cutter's plugin directory, then restart Cutter. Cutter shows that
directory and the loaded plugins under Edit > Preferences > Plugins. When no
session in the bridge directory answers, `list_cutter_sessions` reports
`no_live_bridge_found` with a limitation that names the possible causes. Whether
or not a session answers, it also counts descriptor files it could not read,
without claiming they belong to a session, and published sessions that did not
answer, because neither is listed. If Cutter lists the plugin as loaded but
discovery still finds no session, check that the bridge directory is writable
and has free space: the bridge does not log a failure to publish its session.

Official Cutter 2.5.0 builds have been observed to reject Python plugins at
startup: Cutter's own sample plugin in the Linux AppImage, and this bridge and a
minimal independent plugin on macOS arm64
([rizinorg/cutter#3659](https://github.com/rizinorg/cutter/issues/3659)). The
log then shows `Plugin's create_cutter_plugin() function did not return an
instance of CutterPlugin` and `Loaded 0 plugin(s)`, and no session is
published. Because a minimal plugin fails the same way, a change to REA's
bridge is not expected to help; the cause is unconfirmed upstream. Cutter 2.4.1
loaded the bridge on the same macOS arm64 host, where discovery and an `ij`
command worked. Other hosts and Cutter builds have not been checked.

The plugin publishes the SHA-256 of its own file on its session descriptor.
Discovery reports each session's `bridge_source`: `packaged` when it matches
REA's packaged `bridge/cutter/rea_bridge.py`, `modified` when it differs, and
`unknown` when the plugin predates this field. `cutter_command` refuses a
`modified` session before sending anything and names the packaged plugin to
copy into Cutter's `plugins/python` directory. An `unknown` session still runs.
For `modified` and `unknown` sessions, discovery also returns
`bridge_source_recovery`, which names the packaged plugin to copy before
restarting Cutter.

The client and plugin must support the current v2 handshake; older peers are
rejected before dispatch because they cannot preserve cross-caller recovery proof.
The client checks the final encoded request against
`REA_BRIDGE_MAX_REQUEST_BYTES` before dispatch. The budget applies to request
payload bytes and excludes the terminating LF. Unset, the ceiling is 16777216
bytes (16 MiB). A decimal integer from 7464 to 536870887 is accepted. The floor
fits the largest bounded symbol-name command inside an authenticated Cutter
frame. A Cutter status keeps its session id, connection proof, and up to 64
completion receipts when the frame is tight. The observed `current_file` is
included when it fits. When it does not, the status reports that path as
unknown, and the client does not reuse the descriptor path with the new
generation. The maximum is one byte under Node's 536870888-character string ceiling
so the framing LF still fits. The ceiling counts the encoded payload. A JSON
escape is measured before serialization and is not divided into the maximum
again. A structured Cutter reply is admitted when that encoded payload fits,
including a dense array of numbers. Cutter hashes the HMAC prefix and the payload as separate updates, so
an exact-limit frame does not build one preimage string. The plugin measures and signs the response
from bounded JSON pieces, then writes the authenticated frame in 64 KiB chunks. The bridge searches only the newly read bytes for the framing LF. The client unescapes each socket chunk into one response string, checks the proof, and then parses that string. A fitting reply keeps
the original output and does not retain the paged wire frame plus another concatenated copy. Zero, negative, non-decimal, and out-of-range
values are `configuration_invalid` and do not fall back to the default. The
bridge accepts that full payload size and rejects a larger payload while
bounding the read. An incomplete frame is still `Incomplete bridge request
frame`. An oversized command does not retain a cleanup owner. Hopper uses the
same request payload budget. A Hopper request is serialized when it reaches
the bridge, so one waiting behind Hopper's serial bridge does not retain
another copy of the encoded frame. REA injects a caller-selected value into the
Hopper bootstrap and the bridge also reads the process environment; an injected
value wins. Cutter reads the environment that starts Cutter and publishes
`max_request_bytes` on its session descriptor. A Hopper or Cutter process
started out of band without the setting uses 16777216 bytes. The client
compares that advertisement with its own ceiling before a discovery status probe and before sending a command. A different ceiling is a mismatch only after the hello proves that descriptor is a live authenticated bridge; a stale descriptor is ignored. That hello does not send a status request. Discovery fails if any such live ceiling differs, even when another live session matches. A hello that
never sends its authenticated frame does not hold the bridge accept loop.
At most 8 connections hold a slot. When all are taken, a new accept evicts the oldest connection that has not yet proved the session token; if every slot holds an authenticated connection, the new accept is closed. An authenticated connection is never evicted. An evicted connection keeps its slot until its thread exits, so at most 8 connection threads run; the new accept waits up to 1 second per evicted peer, trying the next-oldest unauthenticated peer after each wait, for at most 8 seconds in total, and is closed if a slot is still held. A failure to start a thread closes that socket without stopping the listener. A status `completed_connection` is the longest prefix of accepted connections that have terminated. It does not treat an earlier connection as finished because a later status reached the command lock first. Scalar values in one Cutter reply are encoded in bounded batches.
A command reply that does not fit keeps its completion state and document
generation, and reports an oversized path as unknown. Cutter response frames use this same ceiling and
also exclude the terminating LF. A command response the client discards because it exceeds that ceiling stays an unknown execution and sets `output_truncated`, so Evidence records the omitted output. Hopper and Ghidra reply lines are bounded separately by
`REA_BRIDGE_MAX_REPLY_BYTES` (`bridge.max_reply_bytes`): default 268435456 bytes
(256 MiB), from 1048576 to 536870888. The client admits the value with each
request. A reply line, or an unterminated tail, above it is refused as a typed
`transport` resource constraint naming the setting; REA discards the bytes and
closes that bridge connection rather than retaining them.
`cutter_command` reports `output_truncated` and `document_generation` as `null`
when the plugin did not declare them, for example when no reply was read, the
reply was malformed, or an older plugin omitted them. A null generation means
the document may have changed; list sessions again before choosing an
`expected_generation`. Evidence carries a limitation for each unknown field.
With `json: true`, Cutter command output retains integer literals outside
JavaScript's safe integer range as decimal strings, so 64-bit addresses and
offsets keep their original digits.
Each bridge request waits 25000 ms. The Cutter hello frame still must arrive
within 1 second. The authenticated command frame is read with one second per
mebibyte of `REA_BRIDGE_MAX_REQUEST_BYTES`, and that read never waits longer
than the same 25000 ms. Discovery admits at most 256 descriptor
candidates and reads and probes at most eight concurrently. A larger directory
reports `bridge_directory_capacity_exceeded`. This release has no runtime
override for the 25000 ms request deadline or the 256-candidate discovery
budget. Those limits do not follow `REA_BRIDGE_MAX_REQUEST_BYTES`.

Terminal receipts are recovered before another command, including from a new CLI
invocation. A signed status response also confirms completion of older bridge
connections after its UI dispatch, preserving recovery proof for a caller whose
receipt another caller has acknowledged. Neither receipt recovery nor a status
probe retries the original command. Failed acknowledgements remain pending and
block new commands until they can be retried successfully. Status proof failures
identify `cutter_command` and retain `status` in
`details.diagnostics.auxiliary_operation`; malformed proof still blocks dispatch.
Descriptor failures likewise retain the requesting operation through cleanup.
If a completion-proof read fails while an earlier command is unresolved, retry
admission preserves both errors and their independently owned resources. Releasing
one owner does not settle the other, and the command is not replayed to recover proof.
Command admission reports typed cancellation and treats the caller's abort reason
as opaque metadata, without inferring cleanup ownership from it. A generation
mismatch is an input correction only when the authenticated reply confirms
`not_started`. Missing or ambiguous execution state retains the command's
completion uncertainty until terminal proof arrives, even if the reply names a
generation error.

## Configuration and coverage

The optional `REA_OBJDUMP_COMMAND`, `REA_GDB_COMMAND`, and `REA_RIZIN_COMMAND` values select executable names or paths; otherwise REA searches `PATH`. The Rizin suite tools infer their `rz-*` executable from the same `REA_RIZIN_COMMAND` value. On Windows, REA searches `PATH` and `PATHEXT` for a bare objdump or Rizin name itself and refuses with `capability_unavailable` (`boundary: "provider-lookup"`) when it is not found, rather than letting Windows also search the current directory. Values are passed directly to process spawning, not expanded as shell command lines. A host executable launch refusal preserves the selected command and host error code, with recovery through the corresponding command setting, PATH, or execute/search permissions. GDB does not retry that refusal with MI2; its MI2 fallback applies to protocol initialization failures. Provider versions and capabilities remain unknown until observed from the installed tool and verified in the corresponding real-provider lane. The Rizin version that Evidence records is the installed tool's `-v` banner, described above; it is an observation, not lane verification.

Provider capture limits are separate from the MCP response budget. A result that fits the provider limit may still exceed the default 10 MiB MCP response budget and return a transport `resource_constraint`. Configure `REA_MCP_MAX_RESPONSE_BYTES` to match a larger client receive buffer when that client supports one; otherwise use retained Evidence/export or complete CLI JSON output. See [MCP response limits](reference/mcp-contracts.md#tool-results).
