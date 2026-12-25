# Offline WebAssembly artifacts

`inspect_wasm_artifact` / `inspect-wasm-artifact` inspects explicitly selected
local WASM bytes using a caller-installed
[wasm-tools](#configure-wasm-tools) executable. No active binary target is required. REA does not install tools or fetch artifacts and does not execute WASM.

`open_binary` is not the WASM inspection route. A recognized WASM v1 header
returns `target_unavailable` with category `unsupported_target` and constraint
`wasm_requires_static_inspection`, including the selected path in a valid
`inspect_wasm_artifact` call. Use that target-free tool or
`rea inspect-wasm-artifact <path> --format json` with the toolchain below.
Check `binary_session` for configured capability availability. A recognized
header is not validation of the complete module; missing wasm-tools is reported
separately as an unavailable capability, not as missing native engine support.

The recognized WASM header is checked before automatic database routing from a
.hop filename. Renaming a module to .hop therefore keeps the static-inspection
diagnostic. An explicit database selection or raw/COM format selection retains
the caller's requested interpretation; ordinary .hop database routing is unchanged.

## Configure wasm-tools

Install [wasm-tools](https://github.com/bytecodealliance/wasm-tools) 1.264.x:

| Host    | Install                                                                                                                                                                                                                                | Found without a setting                                                               |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| macOS   | `brew install wasm-tools`, or `cargo install --locked wasm-tools@1.264.0` once Homebrew ships a later minor                                                                                                                            | PATH, then `/opt/homebrew/bin/wasm-tools` or `/usr/local/bin/wasm-tools`              |
| Linux   | Copy `wasm-tools` from the `x86_64-linux` or `aarch64-linux` archive on the [release page](https://github.com/bytecodealliance/wasm-tools/releases/tag/v1.264.0) into `/usr/local/bin`, or `cargo install --locked wasm-tools@1.264.0` | PATH, then `/home/linuxbrew/.linuxbrew/bin/wasm-tools` or `/usr/local/bin/wasm-tools` |
| Windows | Extract `wasm-tools.exe` from the `x86_64-windows` or `aarch64-windows` zip on the [release page](https://github.com/bytecodealliance/wasm-tools/releases/tag/v1.264.0), or `cargo install --locked wasm-tools@1.264.0`                | PATH only; otherwise set `REA_WASM_TOOLS_PATH`                                        |

Distribution packages can be older than 1.264.0 (Debian 13 backports ships
1.239.0), and REA refuses those releases. It also refuses later minor releases
until they are verified: `wasm-tools print` changed its text in 1.260.0, and the
options REA passes arrived in 1.260.0 and 1.263.0. With no setting, REA uses the
first executable `wasm-tools` on the PATH it was started with, then the fixed
locations above. They cover MCP clients launched from a desktop session, whose
PATH often omits Homebrew. Relative PATH entries are skipped. `rea doctor`, `rea
config` and an unavailable WASM result name the install step for the host they
run on.

To use another copy, set `REA_WASM_TOOLS_PATH` to the absolute path of the
executable (with `.exe` on Windows). To save it for subsequent CLI calls and MCP
server launches, run:

```bash
rea config --set REA_WASM_TOOLS_PATH=/absolute/path/to/wasm-tools
```

A variable set in the CLI or MCP launch environment takes precedence.
`rea config --get REA_WASM_TOOLS_PATH --json` and `rea doctor --json`
report the effective path and its source; with no setting, doctor reports the
discovered executable. Restart an already running MCP server after changing the
setting. A relative or missing configured path is reported against the setting;
REA does not fall back to discovery when the setting is present. Missing
executables, unsupported banners and inaccessible tools produce actionable
unavailable diagnostics. Capability discovery reports configured availability;
execution validates the executable file and its version banner. Host
process-ownership and private-workspace controls must also be available. The
real-tool profile has been exercised on macOS arm64; other hosts require their
own verification.

`REA_WABT_BIN_DIRECTORY`, which selected WABT's `wasm-validate`, `wasm-objdump`
and `wasm2wat` before this provider ran wasm-tools, is retired. REA ignores it,
so an existing environment or saved configuration keeps starting; `rea doctor`
reports it as unused, and `rea config --unset REA_WABT_BIN_DIRECTORY` removes a
saved value. It can no longer be set. A host that has WABT but no wasm-tools
reports WebAssembly inspection as unavailable until wasm-tools is installed. To
migrate on any host:

1. Install wasm-tools with the step for the host in the table above.
2. Run `rea doctor --json`. `staticProviderSettings.REA_WASM_TOOLS_PATH` reports
   the discovered executable; on Windows without a PATH entry, run
   `rea config --set REA_WASM_TOOLS_PATH=C:\path\to\wasm-tools.exe` first.
3. Run `rea config --unset REA_WABT_BIN_DIRECTORY` if doctor reports the
   `wasm-tools-retired-wabt-setting` check, and remove the variable from any
   client registration that sets it.
4. Restart a running MCP server so it reads the new configuration.

Configuration failures do not establish anything about the selected WASM bytes.
For a rejected version probe, `details.diagnostics` identifies the executable,
how it was selected, the verified version, accepted release range and
configuration key; `details.captured_output` preserves its actual stdout and
stderr, including empty banners or warnings. Fix the reported executable, access
or release rather than changing the module or repeating an unchanged call.
`wasm-tools --version` must print `wasm-tools <release>` on stdout with empty
stderr (a source build's ` (<commit> <date>)` suffix is accepted), and that
release must fall within the accepted range (`>=1.264.0 <1.265.0`, verified with
1.264.0). A later patch in that range is admitted: the observed banner becomes
`tool_profile.release` and the `provider.version`, and the report states that
only 1.264.0 was verified. For CLI calls, set the environment before the next
invocation. For MCP, change the server's launch environment and
restart/reconnect that server; exporting a variable in a different shell does
not update a running server. REA never installs tools or relaxes version
admission to recover.

## Inspect a module

```bash
rea inspect-wasm-artifact \
  /artifacts/module.wasm --glue-paths /artifacts/glue.js \
  --candidate-paths /artifacts/other/module.wasm --format json
```

Equivalent MCP input:

```json
{
  "name": "inspect_wasm_artifact",
  "arguments": {
    "path": "/artifacts/module.wasm",
    "glue_paths": ["/artifacts/glue.js"],
    "candidate_paths": ["/artifacts/other/module.wasm"]
  }
}
```

Each selected regular file is read through the existing stable artifact reader;
symlinks, changing files and files over the selected `max_input_bytes` (default
8 MiB) fail closed. An oversized input returns `resource_constraint` with
resource `file-size` and the effective allowance in
`reported_limits.maximum_input_bytes`. Its recovery names `max_input_bytes`;
raise that per-call value before retrying the same complete file. WASM bytes are copied
into a private workspace as read-only `module.wasm`; its digest is rechecked
before and after each command. Bytes that do not begin with the binary magic
`\0asm` are rejected before any command runs, because wasm-tools would
otherwise parse WebAssembly text. wasm-tools then validates with
`wasm-tools validate --features all,-component-model`, interprets optional
custom sections with the same command plus `--validate-custom`, lists sections
with `wasm-tools objdump`, and decodes with `wasm-tools print --features
all,-component-model` and its `--skeleton` form; every command runs with
`--color never` and `RUST_LOG=off`. Each objdump row is corroborated against the
selected bytes (section id, size, custom-section name, contiguous coverage). The
result retains selected byte SHA-256 and size, section payload ranges (after
each section's id and size; a custom range includes its name), objdump output as
`headers`, the skeleton WAT as `details`, exact import/export WAT forms, decoded
WAT and its UTF-8 SHA-256. Start and data-count rows report the value read from
their payload. Components are outside this core-module profile and are rejected
by validation with wasm-tools' diagnostic. Producer format drift and invalid or truncated modules
are failures, with validation diagnostics and partial Evidence retaining
selected byte identity and tool provenance.
If inspection stops after selected files were read, partial Evidence also keeps
the completed candidate file identities and glue parse observations. A stable
read remains observed when descriptor finalization later fails; cleanup still
requires retry. Partial Evidence for a glue read whose finalization fails
before decoding retains its digest with `not-performed` parse status. Invalid
UTF-8 retains the digest with failed parse status. Neither case invents
references, and a failed file read contributes no invented facts.
These independent observations do not establish that the selected WASM module is
valid: partial results state whether wasm-tools validation is unknown, rejected the
module, or succeeded before a later inspection failure.
CLI errors include this partial Evidence inline. MCP errors can return its
`retained-evidence` reference in `details.partial_observation`; use
`get_evidence_bundle` with `detail: "records"` and that `evidence_id` filter to
retrieve the matching record.

Core validation remains authoritative when an optional custom section cannot
be interpreted. `validate --validate-custom` stops at its first error and
reports one diagnostic with the file offset it reached; that diagnostic, and any
`;; failed to parse custom section` comment `wasm-tools print` emits, is
preserved in `custom_section_warnings` with tool `wasm-tools`.
`debug_name_metadata` reports whether the optional name section was absent,
fully interpreted, uninterpretable, or unknown: an error whose offset falls
within a name section (including its last byte) makes it uninterpretable, and an
error elsewhere or without an offset leaves coverage unknown, because validation
stopped before reaching any later name section. A repeated name section is
uninterpretable. `wasm-tools print` uses the name section for identifiers and
does not render it as a custom annotation; other custom sections become
`(@custom ...)` annotations. A custom-section name that is not valid UTF-8 makes
the module invalid under wasm-tools validation, so it is rejected rather than
reported with a warning.

Historical Evidence produced by the earlier WABT profile (`tool_profile.source`
`https://github.com/WebAssembly/wabt`, three tools) stays readable for views and
comparison; missing metadata coverage there is `unknown` and missing warning
history is `null`. New inspections always use the wasm-tools profile.

The tool profile preserves upstream release/source identity, the resolved
executable path, its digest, the exact banner and each command's arguments. The
executable digest is checked again after each command. Caller-supplied tools are trusted programs;
version and digest recording are not publisher authentication or an OS sandbox.
Each wasm-tools version/analysis command defaults to a 30,000 ms deadline. Set optional
MCP `command_timeout_ms`, or CLI `--command-timeout-ms <milliseconds>`, to select a
positive integer up to 2,147,483,647 ms (the runtime timer range) for that call.
The selected deadline is retained as `tool_profile.timeout_ms` and, when supplied,
in Evidence parameters. It applies separately to each command, not the whole
inspection, file admission or cleanup. The MCP client must allow time for all
commands, file checks, cleanup and delivery. A provider timeout reports the
actual selected deadline and these recovery controls; increasing only the client
deadline does not change the provider budget. No server restart is required to
change this per-call setting. Resolve incomplete cleanup before another attempt.

To change the default across new MCP operations, set `wasm.command_timeout_ms`
through `update_analysis_settings`. An explicit `command_timeout_ms` still wins;
correct that argument if it caused the timeout. Runtime defaults do not insert
omitted arguments into Evidence parameters. See the
[analysis settings and recovery](../../reference/limits-and-recovery.md#precedence-and-lifetime).

For example, `rea inspect-wasm-artifact /artifacts/module.wasm
--command-timeout-ms 60000 --format json` uses a 60-second deadline for each
wasm-tools command. Set MCP `command_timeout_ms: 60000` for the same deadline.
The CLI returns complete Evidence. With MCP `detail: "summary"`, the server
retains complete Evidence and returns a summary after the same analysis.

The default input, executable, and combined command-output allowances remain
8 MiB, 64 MiB, and 32 MiB respectively. Select `max_input_bytes`,
`max_tool_bytes`, or `max_output_bytes` (CLI `--max-input-bytes`,
`--max-tool-bytes`, `--max-output-bytes`) to change one allowance for the next
inspection. Values are positive integer bytes; the advertised schema maximum
follows the runtime's single-string or Buffer representation ceiling. Raising a
budget does not reserve host memory or raise another budget, the command
deadline, or the client's receive buffer. No REA restart is required. Unset
values preserve the defaults, and explicit values remain in Evidence parameters.
The same effective input/tool limit is used for initial and integrity rereads.
Before cloning and committing complete Evidence, REA accounts for the actual
escaped JSON representation and authentication copies. A large command budget
does not guarantee that the complete report fits the runtime's single-string
ceiling or available heap. Those refusals name the distinct representation or
heap constraint; increasing `max_output_bytes` cannot repair them. Reports
use no redundant raw-result mirror, but exact import/export forms and derived
interface facts can still expand beyond their source WAT size.

A limit failure names its effective byte value and exact per-call control.
Raise that control, resolve incomplete cleanup, then retry the same complete
artifact. Do not truncate required module bytes. If already at the runtime
maximum, report the limit or explicitly select another suitable complete input.
Output past the budget fails with `resource_constraint`, including a `--version`
probe; no truncated output is claimed as a successful inspection. Both streams share the
budget, so a stream that starts after the other has filled it retains nothing.
The captured output keeps up to the first 4,096 bytes that each stream retained,
each stream's observed byte count, including bytes omitted by the output budget,
and the exit code and signal. Retained text
can end in U+FFFD where the budget cut a multi-byte character.

All commands use existing owned-process cancellation and cleanup. Workspace
cleanup failures remain explicit errors with resource paths.

WAT is a decoded representation, not original source or proof of runtime
behavior. Custom annotations can preserve payloads, but WAT does not establish original
binary layout or round-trip byte identity. Original byte identity and objdump
output retain that distinction. Import/export forms retain exact escaped WAT names. Unescaped objdump display
names are not parsed as unambiguous identifiers.

Optional JavaScript glue uses the existing Babel parser and AST traversal. It
retains `.wasm` string literals and literal templates with source coordinates,
selected glue byte identity and parser status. Relative filesystem matches become
local path candidates. URLs, query/fragment variants and unmatched paths retain
basename candidates, including multiple matches, or remain unresolved. These are
literal associations, not proven data flow, runtime loading or URL-to-file
identity. Computed strings, aliases and dynamic imports require further evidence.
Candidates are caller-selected files; their identity does not imply validation.

Both CLI and MCP use the same typed port and application service. MCP publishes
SDK-compatible schemas and records Evidence for `get_evidence_bundle` readback.
See [wasm-tools provenance](https://github.com/morluto/rea/blob/main/third_party/wasm-tools/README.md) and
[testing lanes](../../testing-lanes.md#offline-wasm-artifacts) for real-tool verification.

## Delivery budget

The one-shot CLI command `rea inspect-wasm-artifact` returns complete Evidence
inline and has no `--detail` option.

On an MCP server that retains Evidence and offers `inspect_analysis_view`, call
`inspect_wasm_artifact` with `detail` omitted. Complete Evidence is returned
inline when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget).
Above the budget, the server can return a retained summary. It keeps the
artifact identity and byte count, validation, debug-name metadata, custom-section
warnings, section/import/export/candidate/glue counts, WAT metadata, tool
profile, runtime and network facts, and limitation count. Follow `delivery.next`
in the automatic summary to page the complete retained record. If the summary
is withheld, MCP returns `resource_constraint` with the paging call at
`details.reported_limits.agent_budget.next`. Other MCP sessions return complete
Evidence subject to the transport limit.

Explicit `detail: "summary"` requests the summary directly and retains
the complete Evidence in the session. Pass its
`normalized_result.parent_evidence_id` to `inspect_analysis_view` kind `wasm`
for import/export rows or UTF-16 WAT pages. `detail: "complete"` requests
complete Evidence inline even above the budget, subject to the transport limit.

## Compare core-module interfaces

Inspection adds producer-owned typed `interface` facts while keeping exact WAT
import/export forms. Function/tag signatures resolve type indices; table/memory
limits, memory page size and global value type/mutability remain explicit.
Modules that use garbage collection are read like any other: every member of a
`rec` group takes its own type index, and references to abstract types (`anyref`,
`(ref extern)`, ...) are recorded in the text format's short spelling. A
reference to a type the module defines, such as `(ref 5)`, keeps a null
signature and an issue, because its index means nothing in another module.
Other unadmitted types do the same. Exact decoded names retain escapes, empty names, BOM and punctuation.
Internal WAT labels are display identifiers: a repeated label in a type or
function/table/memory/global/tag index space is ambiguous. Named references to
it retain null signatures or indices and an explicit issue; numeric references
and uniquely named definitions keep their own identity. Comparison treats an
unresolved signature as unknown, including in self-comparison. Inventory
completeness describes observed import/export entries, independently of type
resolution. This facet is absent in historical Evidence that did not examine
typed interfaces. A comparison with such Evidence on either side reports
`coverage: "unknown"`, because that side's declarations cannot be told; a
partial inventory or an unknown entry on otherwise known sides is `partial`.

`compare_wasm_interfaces` accepts two complete `inspect_wasm_artifact` Evidence
records, or exact retained references in the current MCP session, and required
`scope: "imports" | "exports" | "both"`. It uses producer-owned typed facts
without rereading the artifact and needs no active wasm-tools. CLI accepts
portable inline Evidence in one JSON document, or
resolves the same retained-reference inputs from an explicit saved bundle:

```bash
rea compare-wasm-interfaces comparison-input.json --evidence-bundle /absolute/path/evidence.json --json
```

```json
{
  "left": { "kind": "retained-evidence", "evidence_id": "ev_<left-digest>" },
  "right": { "kind": "retained-evidence", "evidence_id": "ev_<right-digest>" },
  "scope": "both"
}
```

Omit `--evidence-bundle` when the CLI input contains complete inline records.
Resolve summary delivery to its complete `normalized_result.parent_evidence_id`
before comparing. References preserve that exact source identity and coverage;
the bundle supplies no facts absent from the selected record.
Results retain both input Evidence IDs, artifact paths/digests/lengths and every
selected occurrence. Unique names are added, removed, changed or unchanged;
duplicate names and unsupported signatures are unknown. Incomplete or historical
inventories never establish absence. Imports group by module/name, exports by
name, so a change of kind is visible. Output ordering is deterministic.

Static type equality does not establish runtime compatibility, ABI compatibility
or linking success. A signature lists parameter and result types, not a function
type's recursion group or supertypes. Comparison covers core modules; WebAssembly components and
canonical ABI relationships belong to their separate inspection workflow.

After building, run `node scripts/verify-wasm-interface-comparison.mjs` for
original-module comparison through the compiled CLI and stdio MCP. It uses
owned fixtures built with `wasm-tools parse` and the same wasm-tools selection
as REA (`REA_WASM_TOOLS_PATH`, PATH, then the well-known locations); no WASM
module is instantiated or executed.

Glue parsing accepts Node-supported WASM source-phase imports, including
`import source module from "./module.wasm"` and
`await import.source("./module.wasm")`. Their string literals retain the same
coordinates and local candidate associations as ordinary import literals; these
are static source observations, without module instantiation or execution.

Typed interface decoding separately charges `max_interface_bytes` (default
32 MiB; CLI `--max-interface-bytes`). The selected allowance applies to both
nested WAT parsing and retained typed entries, so increasing it is not blocked
by an independent fixed nested-parser cap. A partial interface preserves the
original WAT, admitted entries, exact exhausted allowance and retry guidance.
Inspect the same complete module again with a larger value to recover omitted
typed facts.

`compare_wasm_interfaces` accepts its own `max_interface_bytes` in the JSON
input, also default 32 MiB. It admits selected entries and group metadata before
building the comparison inventory. A larger comparison budget cannot upgrade
an already partial inspection: first recover the producer Evidence, then compare
those exact replacement records. Both allowances retain independent runtime
serialization and heap boundaries.

Auxiliary `candidate_paths` and `glue_paths` each retain a default admission of
16 paths. Set `max_artifact_paths` (CLI `--max-artifact-paths`) to admit a larger
explicit selection. Admission happens before any provider acquisition or command,
and errors report the selected list, requested count and required control.
Per-file byte budgets still apply to each admitted path; increasing the path
count does not raise those limits or reserve host memory.
