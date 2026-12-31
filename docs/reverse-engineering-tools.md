# Reverse-engineering tool integrations

REA can call caller-supplied GNU objdump, GDB, Rizin, and Radare2 installations. REA does not install or update these tools. Static objdump/Rizin/Radare2 workflows use the same services from CLI and MCP. GDB's persistent MCP sessions and ephemeral CLI command are available only on Linux. Persistent debugger sessions exist only for the lifetime of the REA MCP server process.

In a shared MCP server, unrestricted Rizin, Radare2, and Cutter commands, GDB console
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

`inspect_with_objdump`, `rea list-objdump-architectures`, one-shot `execute_rizin_command`, `execute_radare2_command`, and `compare_with_radiff2` accept `command_timeout_ms` (CLI: `--command-timeout-ms`). Omitted means 120000. The integer range is 1 to 2147483647. Target preflight (stat and digest), helper identification, and the one-shot command share one budget across the whole call: each stage gets what remains of it. For `inspect_with_rafind2` and `compare_with_radiff2` the suite-tool launch also stays inside one budget: helper resolution, dependency probes, target preflight and the command share the selected `command_timeout_ms`, and a request whose budget runs out first returns the timeout without starting the command. It applies on the next call; no restart is required. It does not raise the separately selected `max_output_bytes`, a Ghidra or Hopper startup deadline, or a debugger session deadline.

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

`start_rizin_debug_session` and `rea debug-with-rizin` require an explicit `inferior_tty` on Linux. REA asks Rizin to launch the target with stdin, stdout and stderr routed to that caller-selected TTY and `dbg.exitkills=false`; the target can therefore continue running, reading input from the TTY and writing to it after REA closes the debugger. This is a visible target input and output effect, and the caller is responsible for selecting a suitable terminal that remains available. REA sends Rizin its commands on Rizin's own stdin, so a target left on that stream would read them. Before closing, REA serializes after the active command, parses the structured `olj` descriptor list, detaches only a unique `ptrace://` descriptor, confirms its absence, reads back `dbg.exitkills=false`, verifies `/proc/<pid>/fd/1` and `/proc/<pid>/fd/2` still identify the selected TTY by device and inode, and refuses to detach while `/proc/<pid>/fd/0` is Rizin's command stream. A target may close or replace its own stdin. If a previously identified inferior exits after Rizin confirms detach, REA verifies that the original process has ended instead of requiring output descriptors from an exited process. Unresolved identity or ambiguous readback keeps the Rizin session owned for retry. After output limits or a failed command interval, cleanup first waits up to 500 ms for a fresh private NUL-delimited marker, discarding earlier frames before obtaining that new inferior readback. Synchronization never reopens user command admission. When that marker is observed, the following inferior readback still decides detach; an unknown inferior identity or a refused detach retains the cleanup owner for retry. When it is not observed — the debugger is blocked in a running command or its command transport is unavailable — REA terminates the directly owned Rizin process and reports the target's state and output route as unknown; the target may continue running. Caller cancellation keeps its exact reason and typed cancellation outcome even when cleanup remains incomplete; a successful retry resolves that retained cleanup state. Cancellation during final cleanup retains the captured observation and cleanup owner. An already observed startup or protocol failure remains primary and retains a later cancellation as a secondary failure; recovering the transport does not erase that original diagnosis. Persistent Rizin debugger sessions are unavailable outside Linux because this verification depends on `/proc`.

Persistent command Evidence retains the caller-selected and resolved startup paths in `parameters.launch_provenance`. These paths describe launch provenance, not the current target after unrestricted commands. Command Evidence names the session as its subject, `{ "kind": "session", "session_kind": "rizin", "id": <session_id>, "target": … }`, where `target` is the launch file REA hashed before Rizin started (`{ "kind": "file", "sha256", "format": "file", "architecture": null, "selection": null }`). Later debugger commands do not rebind it. If the launch file cannot be hashed (for example it does not exist or is not a regular file), the session still starts, `target` is `{ "kind": "unknown", "reason": "not-observed" }`, and a limitation records the reason; cancellation or a descriptor that cannot be closed during the hash fails the start. `rizin_debug_session_status.output_invalid_utf8` reports whether lossy frame decoding has been observed during the session. Command Evidence sets `output_invalid_utf8` only when loss was observed in frames collected for that command, including retained partial output; earlier startup or command frames do not mark later valid output as lossy.

Session status retains up to 64 recent protocol frames. Each history entry keeps a complete-character UTF-8 prefix of at most 16 KiB, plus a truncation marker when needed; `recent_output_truncated` reports omitted history. This history budget also accounts for replacement characters from invalid UTF-8. It does not shorten command Evidence, whose output budget defaults to 16 MiB. Rizin debug startup waits 30000 ms with no runtime override. Each command frame defaults to 120000 ms; its deadline, command-output budget, session capacity and pending-command queue use the [shared debugger launch settings](#debugger-launch-settings). The 16777216-byte frame cap and 4096-frame command cap remain fixed. Evidence names the cap that stopped the command. The one-shot `command_timeout_ms` setting does not change a debug session.

### Stopped debugger sessions

A Rizin or GDB session stops accepting commands when REA stops it, for example after an output or frame limit, a command deadline, cancellation or a protocol failure, or when the debugger process exits. REA keeps the stopped session and the first reason it observed until `close_rizin_debug_session` or `close_gdb_session` releases it, including after a retried cleanup succeeds. `rizin_debug_session_status` and `gdb_session_status` then report `state: "closed"` with that reason in `closed_reason` and its code in `closed_reason_code`: `input-stream-failure`, `output-correlation-failure`, `command-deadline`, `command-cancelled`, `server-shutdown`, `close-requested`, `process-exited` or `stopped`. A later `rizin_debug_command` or `gdb_console` on the session fails with `capability_unavailable`; `details.reason` carries the same reason and `details.diagnostics.session_stop` the same code (when that failure also left cleanup incomplete and REA reports `cleanup_incomplete`, the stopping failure and its code are under `details.diagnostics.primary_error`), and the remediation is to close the session and start a new one. A `session_id` that this server never returned, or that close already released, fails with `invalid_request` instead.

When REA cannot confirm that an owned Rizin or GDB process stopped, it keeps the session for cleanup retry and the failure carries `details.diagnostics.debugger_cleanup`: `output-unsettled`, `detach-pending`, `inferior-disposition-unverified`, `inferior-identity-unverified`, `windows-stop-unsafe`, `detach-unsupported`, `detach-timeout`, `detach-unconfirmed`, `inferior-state-unknown`, `multiple-inferiors`, `no-durable-output-sink`, `inferior-tty-changed`, `detach-failed`, `process-did-not-exit` or `stop-failed`. For example, closing a GDB session whose debugger exited before its inferior was detached or confirmed absent reports `inferior-disposition-unverified`, and a GDB session with several live inferiors reports `multiple-inferiors` when REA closes every session. The code is on the returned failure itself, including startup failures, cancellations and composed `cleanup_incomplete` results. When `rea debug-with-gdb` or `rea debug-with-rizin` cannot confirm its final cleanup, `details.diagnostics.debugger_cleanup_codes` lists the codes beside `retained_debugger_pids`.

### Debugger launch settings

GDB and Rizin share these settings in the environment that launches REA.
Persistent Radare2 session commands share the command deadline, and
`radare2_command` and `start_radare2_session` accept a per-call
`command_timeout_ms` that overrides it. On a start, that budget applies
only to the optional `initial_commands`; it does not bound the launch or
readiness waits themselves:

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
rea debug-with-rizin --inferior-tty /dev/pts/7 ./program dr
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

## Radare2

`execute_radare2_command` and `rea execute-radare2-command` run one selected Radare2 command against a local artifact. The one-shot profile uses `-N -q -c`, suppressing user rcfiles while leaving plugins available. Commands and plugins run with the REA process user's security context and may access files, the network, or perform other actions. REA preserves raw output and does not claim that command-specific JSON has one universal schema; JSON-producing commands (the `j` suffix) return whatever the installed Radare2 emits.

Radare2 is a separate engine from Rizin; the two have diverged since the 2020 fork, and command names or JSON fields are not interchangeable between them. Point `REA_R2_COMMAND` at the radare2 executable you supply (for example via Homebrew, a distribution package, or a source build); REA never installs it or manages its `r2pm` packages.

```sh
rea execute-radare2-command ./program ij
```

Captured stdout and stderr are retained up to a combined limit of 16 MiB by default; `max_output_bytes` selects another bound for the next call. `output_truncated` marks output beyond that limit. One-shot commands use the `command_timeout_ms` budget described above.

The one-shot tool runs no analysis on its own: every call starts a fresh Radare2 process, so a listing command such as `aflj` on an unanalyzed artifact returns an empty array. Chain the analysis and the listing inside one call — `rea execute-radare2-command ./program "aaa; aflj"` — and both parts run in that process, with the combined output kept in full up to the capture limit (verified against radare2 6.2.6: `aflj` alone printed `[]` while `aaa; aflj` listed the functions). For repeated queries against the same artifact, start a session instead so `aaa` runs once; a one-shot call re-pays the analysis every time.

Persistent analysis sessions are available through `start_radare2_session`, `radare2_command`, `radare2_session_status`, and `close_radare2_session`. A session runs `radare2 -N -q0` with NUL-delimited frames on every platform; no inferior, TTY, or `/proc` verification is involved because no target is executed. REA never runs analysis automatically — coverage is whatever commands the caller runs, so `aaa` (or a narrower variant) is the caller's first command. Commands inside a session are unrestricted like the one-shot tool and may access files, the shell, network, or loaded plugins; their effects are not bound to Evidence. Command output is returned raw, with `parsed` carrying a best-effort JSON projection when the output parses and the raw output remaining authoritative otherwise. Sessions are bounded: at most 8 concurrent sessions, 16 MiB per frame and per command. Each command uses `command_timeout_ms` when supplied, otherwise `debugger.command_deadline_ms` (launch seed `REA_DEBUGGER_COMMAND_DEADLINE_MS`, default 120000 ms); the budget covers both the wait for a free command slot and the command run. A command that times out after it was sent stops the session and returns retained partial output; one that times out while queued behind another command fails that call only and leaves the session running. Starting, running, or closing a session in a shared MCP server retires any active binary-analysis session, matching the one-shot tool. The session lives for the lifetime of the REA MCP server process.

```text
start_radare2_session {"path":"/tmp/program"}
radare2_command {"session_id":"…","command":"aaa"}
radare2_command {"session_id":"…","command":"aflj"}
radare2_session_status {"session_id":"…"}
close_radare2_session {"session_id":"…"}
```

Session commands speak the r2pipe2 protocol (radare2 6.1.0+): each command returns one JSON reply whose `res` field becomes `output`, and `command_error`, `command_code`, and `command_logs` carry the reply's error flag, return code, and log messages. radare2 reports many command failures — for example a missing decompiler plugin or decompiling at an offset with no function — with `error:false` and the reason in `logs`, so `command_logs` is preserved rather than trusting the flag alone. A frame that is not a r2pipe2 reply envelope is treated as a protocol failure and stops the session; a reply that failed before producing output (`error: true` with `logs` and no `res`) is a command failure, not a protocol failure, and keeps the session. Do not request `json:true` in the wrapper: on radare2 6.2.4 non-JSON command output produces invalid reply frames (a bare token or a missing `res` value), so REA keeps `res` as a string and applies its own lenient JSON projection. For `aflj` and `izzj`, a token-saving `summary` projection (reduced fields) accompanies the complete `parsed` value. Both listings still carry the raw output and the complete parse: on a 9.1 MiB `libc++_shared.so`, `aflj` produced 2.25 MB and `izzj` 7.17 MB of JSON, which exceeds the default 10 MiB MCP response budget; raise `REA_MCP_MAX_RESPONSE_BYTES` or the client's own receive budget for targets that size — the one-shot CLI runs its own fresh session and cannot return a persistent session's results. `start_radare2_session` accepts optional `initial_commands` (at most 16) that run once inside the start admission; a failing initial command closes the session and fails the start, keeping the observations of the commands that already succeeded in `argument_observations`, and a successful start returns each completed initial command's Evidence in `initial_commands` (each entry carries `argument` and `observation`) so the caller sees what already ran.

Decompilation is available through either surface when the r2ghidra plugin is installed by the user (`r2pm -ci r2ghidra`; REA never installs or manages plugins): run `pdg @ <function>` after analysis. Without the plugin, the failure surfaces in `command_logs` on a session command and in the captured stderr of a one-shot call — the one-shot reply has no `command_logs` field. The r2dec decompiler (`pdd @ <function>`, `r2pm -ci r2dec`) works the same way when installed. Both profiles pass `scr.color=0` as a default, so a plain-text command carries no ANSI escapes unless the selected command changes that setting; REA leaves the engine's output as produced (literal ANSI bytes included) rather than stripping it.

`compare_with_radiff2` and `rea compare-with-radiff2` diff two local artifacts with the radare2-suite `radiff2` tool (the sibling `radiff2` of `REA_R2_COMMAND`, or `radiff2` on `PATH`): `functions` maps to `-Cj -A` for a function-level JSON diff (addr/name/size/match rows), `bytes` maps to `-A` for the byte-level text diff, which covers the files' common prefix: radiff2's static byte mode compares only up to the shorter file, so trailing bytes present in one file alone do not appear as change records. The comparison is read-only with a fixed operation set; both operands must be readable regular files before launch. Evidence digests name `path_a` as the subject, while `path_b` reports `path_b_sha256`, `path_b_sha256_after` and `path_b_changed` in the result; its post-run digest and change flag can be unknown (null) when the second read failed. One-shot commands use the `command_timeout_ms` budget described above.

ESIL emulation is available through session commands; REA adds no dedicated tool. A typical workflow on an analyzed binary: `aei` (init VM), `aeim` (init stack), `aeip` (set the program counter to the current seek; seek with `s <addr>` first to pick an entry), `aer PC=<addr>` (set registers; `aer` lists them), then `aes`/`aesu <addr>` to step or step-until, and `ar <reg>` to read state. ESIL is an imprecise interpreter: it cannot emulate syscalls, imports, or SIMD instructions, so scope it to small self-contained chunks such as decryption or unpacking routines.

radare2 leaves relocations unapplied by default (`HINT: Relocs not applied`). REA keeps that engine default, because applying them never changed function or string discovery in measurements and buys cross references at an `aaa` time cost: on macOS Mach-O (`/bin/ls`, `/usr/bin/ssh`) the gain was 0.1-0.3% references for ~2% time, while on a relocation-heavy aarch64 Linux ELF (`libc++_shared.so`, 9.1 MiB) it was +2% references (95,192 → 97,124) for +5% time. Applying relocations is an engine start-up choice, not a session command: `radare2 -e bin.relocs.apply=true <file>`. Setting it after the file is open, including through `e bin.relocs.apply=true; …` in a session command or a reopen, does not apply them and radare2 still prints the hint. REA's own surfaces spawn the engine without that flag, so use the tool directly when you need the fuller reference set; large ELF targets benefit the most.

`inspect_with_rabin2` and `rea inspect-with-rabin2` extract binary metadata with the radare2-suite `rabin2` tool (derived from `REA_R2_COMMAND`, or `rabin2` on `PATH`). The fixed operation set is read-only and offers no arbitrary-command or extraction surface: `file_info` (`-Ij`), `headers` (`-Hj`), `sections` (`-Sj`), `segments` (`-SSj`), `symbols` (`-sj`), `imports` (`-ij`), `exports` (`-Ej`), `relocations` (`-Rj`), `strings` (`-zj`), `classes` (`-cj`), `libraries` (`-lj`), `entrypoints` (`-ej`), `resources` (`-uj`; `-Uj` on radare2 releases before 6.2.0, chosen from the executable's `-v` banner), `sub_binaries` (`-Aj`, fat binaries), `version_info` (`-Vj`), and `all` (`-gj`). Unlike a full radare2 session, rabin2 only parses the container format, so it never runs analysis and returns quickly on large inputs. `inspect_with_radare2` and `rea inspect-with-radare2` offer the same inventory views through the radare2 executable itself when only `REA_R2_COMMAND` is configured: file_info (ij), sections (iSj), segments (iSSj), symbols (isj), imports (iij), exports (iEj), relocations (irj), strings (izj), classes (icj), libraries (ilj), entrypoints (iej), and hashes (itj). Both surfaces share the fixed read-only operation model and the same raw-output-authoritative Evidence.

`analyze_function_with_radare2` and `rea analyze-function-with-radare2` gather a function dossier in one ephemeral radare2 session: `aaa` runs once, then `pdfj @ <function>` (disassembly), `agcj @ <function>` (call graph), `axtj @ <function>` (cross references), and `pdc @ <function>` (built-in pseudo-C; r2ghidra's `pdg` is not used). The session stops before the call returns, including on cancellation, and the Evidence binds the artifact digest and records the exact commands. When the session's staged directory could not be removed during that stop, the failure carries the session id and the directory: a repeat `close_radare2_session` with that id retries only the directory deletion, without relaunching the engine. The `function` selector is a name or hexadecimal address resolved by the installed radare2 build; JSON field names are tool-version-specific.

**Debug sessions (Linux, macOS and Windows).** `start_radare2_debug_session` starts a persistent radare2 debugger session with `-N -q0 -d` and `dbg.exitkills=true`, then `radare2_debug_command`, `radare2_debug_session_status`, and `close_radare2_debug_session` manage it like an analysis session. The target is executed under radare2's debugger, so REA only offers debug sessions on hosts where that lifecycle is verified: Linux, macOS and Windows. On macOS, radare2's native debugger additionally requires the radare2 binary itself to be signed by a developer identity with the `com.apple.security.get-task-allow` and `com.apple.security.cs.debugger` entitlements (an ad-hoc signed build, such as the default Homebrew binary, fails with `ptrace: Cannot attach: Invalid argument`; see radare2's doc/macos.md). Commands run as NUL-framed r2pipe2 replies; raw stdout/stderr remain authoritative, and captured output is capped at a fixed 16 MiB per frame with a per-call `command_timeout_ms`. Debug commands cannot raise that cap: the one-shot tools' `max_output_bytes` setting does not apply to a persistent debug session.

`execute_rasm2` and `rea execute-rasm2` convert bytes to instructions (`operation: "disassemble"`, `-d`) or instructions to bytes (`operation: "assemble"`) with the radare2-suite `rasm2` tool (derived from `REA_R2_COMMAND`, or `rasm2` on `PATH`). No artifact is read: the input is one line of hex bytes or assembly text, and optional `arch`/`bits`/`cpu`/`endian`/`syntax`/`address` select the architecture plugin and decoder settings (`-a`, `-b`, `-c`, `-e`, `-S`, `-s`). rasm2 owns the plugin and CPU vocabularies and builds differ, so REA checks only their spelling and does not confirm the decoded assembly or the assembled bytes; raw stdout/stderr remain authoritative. Captured output uses the same shared 16 MiB `max_output_bytes` default and per-call `command_timeout_ms`.

`inspect_with_rafind2` and `rea inspect-with-rafind2` search one local file with the radare2-suite `rafind2` tool (derived from `REA_R2_COMMAND`, or `rafind2` on `PATH`). The fixed operation set is read-only: `string` (`-s`), `wide_string` (`-S`), `regex` (`-e`, `/pattern/flags`), `hex` (`-x`, optional `.` nibble masks), and `magic` (`-m`). Rafind2 releases before 6.2.6 run `magic` by launching a separate `r2` helper resolved on `PATH`, so those releases additionally need `r2` installed; releases from 6.2.6 search in-process. Optional `from`/`to` bounds (hexadecimal addresses, `-f`/`-t`) and `alignment` (`-a`) narrow the search; keywords are passed unchanged and rafind2 owns their syntax. Output is rafind2's JSON array of hits; field names are tool-version-specific, raw stdout/stderr remain authoritative, and REA does not normalize them into a version-independent schema. Captured output uses the shared 16 MiB `max_output_bytes` default and per-call `command_timeout_ms`.

`execute_rahash2` and `rea execute-rahash2` hash a local file or one string with the radare2-suite `rahash2` tool (derived from `REA_R2_COMMAND`, or `rahash2` on `PATH`). The fixed operation set is read-only: `hash` hashes the whole file, `block_hash` emits one hash per `block_size`-byte block (`-b`, `-B`) for every selected algorithm, and `string_hash` hashes the provided `input` instead of a file (`-s`). `algorithms` selects one to eight algorithm names (`-a`, default `sha256`); encryption and decryption modes are not exposed. Output is rahash2's JSON array of `{name, hash}` records; algorithm availability and encoding follow the installed tool and raw stdout/stderr remain authoritative. A `block_hash` record carries no block offset: a reply for N blocks and M algorithms holds N×M records, and rahash2 6.2.6 groups them by algorithm (in `algorithms` order, blocks in file order within each group). Match a digest to its block by its position inside its algorithm's group, and treat the record order as tool-version-specific. Captured output uses the shared 16 MiB `max_output_bytes` default and per-call `command_timeout_ms`.

`inspect_with_rasign2` and `rea inspect-with-rasign2` extract signature candidates or inspect a FLIRT signature file with the radare2-suite `rasign2` tool (derived from `REA_R2_COMMAND`, or `rasign2` on `PATH`). The fixed operation set is read-only: `list_signatures` analyzes the selected artifact and returns rasign2's JSON signature records (`-j`, matching the default analysis depth), and `inspect_flirt` parses a FLIRT `.sig` file and returns its signatures as rasign2's text listing (`-f`; rasign2 rejects combining `-f` with `-j`, so this output is not JSON). REA never writes a signature database and exposes no script execution or SDB mutation. Signature fields, hashes, and matching metadata are tool-version-specific; raw stdout/stderr remain authoritative and are not normalized into a version-independent schema. Captured output uses the shared 16 MiB `max_output_bytes` default and per-call `command_timeout_ms`.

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

The optional `REA_OBJDUMP_COMMAND`, `REA_GDB_COMMAND`, `REA_RIZIN_COMMAND`, and `REA_R2_COMMAND` values select executable names or paths; radiff2 is derived from `REA_R2_COMMAND`; otherwise REA searches `PATH`. On Windows, REA searches `PATH` and `PATHEXT` for a bare objdump, Rizin, or radare2 name itself and refuses with `capability_unavailable` (`boundary: "provider-lookup"`) when it is not found, rather than letting Windows also search the current directory. Values are passed directly to process spawning, not expanded as shell command lines. A host executable launch refusal preserves the selected command and host error code, with recovery through the corresponding command setting, PATH, or execute/search permissions. GDB does not retry that refusal with MI2; its MI2 fallback applies to protocol initialization failures. Provider versions and capabilities remain unknown until observed from the installed tool and verified in the corresponding real-provider lane. The Rizin version that Evidence records is the installed tool's `-v` banner, described above; it is an observation, not lane verification.

Provider capture limits are separate from the MCP response budget. A result that fits the provider limit may still exceed the default 10 MiB MCP response budget and return a transport `resource_constraint`. Configure `REA_MCP_MAX_RESPONSE_BYTES` to match a larger client receive buffer when that client supports one; otherwise use retained Evidence/export or complete CLI JSON output. See [MCP response limits](reference/mcp-contracts.md#tool-results).
