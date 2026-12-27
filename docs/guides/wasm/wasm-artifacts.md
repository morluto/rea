# Offline WebAssembly artifacts

`inspect_wasm_artifact` / `inspect-wasm-artifact` inspects explicitly selected
local WASM bytes using caller-supplied WABT tools
([accepted releases](#configure-wabt)). No active binary target is required. REA does not install tools or fetch artifacts and does not execute WASM.

`open_binary` is not the WASM inspection route. A recognized WASM v1 header
returns `target_unavailable` with category `unsupported_target` and constraint
`wasm_requires_static_inspection`, including the selected path in a valid
`inspect_wasm_artifact` call. Use that target-free tool or
`rea inspect-wasm-artifact <path> --format json` with the toolchain below.
Check `binary_session` for configured capability availability. A recognized
header is not validation of the complete module; missing WABT is reported
separately as an unavailable capability, not as missing native engine support.
A [component](#webassembly-components) header returns the constraint
`wasm_component_requires_static_inspection` from `open_binary`, and
`unsupported_target` from `inspect_wasm_artifact` before any WABT command runs.

The recognized WASM header is checked before automatic database routing from a
.hop filename. Renaming a module to .hop therefore keeps the static-inspection
diagnostic. An explicit database selection or raw/COM format selection retains
the caller's requested interpretation; ordinary .hop database routing is unchanged.

## Configure WABT

Set `REA_WABT_BIN_DIRECTORY` to an absolute directory containing executable
`wasm-validate`, `wasm-objdump` and `wasm2wat` (with `.exe` on Windows).
To save the directory for subsequent CLI calls and MCP server launches, run:

```bash
rea config --set REA_WABT_BIN_DIRECTORY=/absolute/wabt/bin
```

A variable set in the CLI or MCP launch environment takes precedence.
`rea config --get REA_WABT_BIN_DIRECTORY --json` and `rea doctor --json`
report the effective path and its source. Restart an already running MCP server
after changing the setting. This also configures plugin installs without a
client-wide environment variable. Missing
executables, unsupported banners and inaccessible tools produce actionable
unavailable diagnostics. Capability discovery reports configured availability;
execution validates tool files and version banners. Host process-ownership and
private-workspace controls must also be available. The real-tool profile has
been exercised on macOS arm64; other hosts require their own verification.

Configuration failures do not establish anything about the selected WASM bytes.
For a rejected version probe, `details.diagnostics` identifies the executable,
tool, verified version, accepted release range and configuration key;
`details.captured_output` preserves
its actual stdout and stderr, including empty banners or warnings. Fix the
reported directory, executable access or release rather than changing the module
or repeating an unchanged call. All three tools must report the same release on
stdout with empty stderr, and that release must fall within the accepted range
(`>=1.0.42 <1.1.0`, verified with 1.0.42). A release above 1.0.42 in that range is
admitted: the observed banner becomes `tool_profile.release` and the
`provider.version`, and the report states that only 1.0.42 was verified. For
CLI calls, set the environment before the next invocation. For
MCP, change the server's launch environment and restart/reconnect that server;
exporting a variable in a different shell does not update a running server.
REA never installs tools or relaxes version admission to recover.

## Inspect a module

```bash
REA_WABT_BIN_DIRECTORY=/absolute/wabt/bin rea inspect-wasm-artifact \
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

The stable artifact reader rejects symlinks, changing files and files over
`max_input_bytes` (default 8 MiB). An oversized module, candidate or glue file
returns `resource_constraint` with resource `file-size` and the effective
allowance in `reported_limits.maximum_input_bytes`. When the reader knows the
file size, it reports `reported_limits.observed_file_bytes`. If that size fits
the runtime maximum, `details.limit.required_value` gives the budget for that
file. A later file can require more. A measured size above the maximum returns
`fixed_ceiling` without a parameter retry. A file that grows during the read
can exceed the budget without a known final size.

REA copies WASM bytes into a private workspace as read-only `module.wasm` and
rechecks its digest before and after each tool. WABT validates with
`wasm-validate --enable-all --ignore-custom-section-errors`, reports sections
through `wasm-objdump -h -x`, and decodes through
`wasm2wat --enable-all --ignore-custom-section-errors`. The result retains
selected byte SHA-256 and size, section payload ranges, full header/detail output
(including module-name preambles), exact import/export WAT forms, decoded WAT
and its UTF-8 SHA-256. Producer format drift and invalid or truncated modules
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
valid: partial results state whether WABT validation is unknown, rejected the
module, or succeeded before a later inspection failure.
CLI errors include this partial Evidence inline. MCP errors can return its
`retained-evidence` reference in `details.partial_observation`; use
`get_evidence_bundle` with `detail: "records"` and that `evidence_id` filter to
retrieve the matching record.

Core validation remains authoritative when an optional custom section cannot
be interpreted. WABT warning output is preserved in `custom_section_warnings`;
`debug_name_metadata` reports whether the optional name section was absent,
fully interpreted, uninterpretable, or unknown. WABT custom-section warnings
whose section attribution is unknown prevent a complete debug-name claim, even
when module names were decoded. They do not establish that the name section is
malformed. Exact warnings retain their producing tool and text. Older portable
reports retain their original strict command profile; missing metadata coverage
is `unknown` and missing warning history is `null`. Decoded WAT retains readable
custom sections; WABT omits a section whose name is invalid UTF-8. In that case
REA verifies the selected bytes, retains the section range and exact producer
diagnostic, and leaves its identity and debug-name coverage unknown. An uninterpretable name section leaves complete
debug-name coverage unknown. Module names decoded before a later metadata
failure remain available for exact objdump framing, including names containing
newlines or NUL; those partial observations do not establish complete optional
metadata.

The tool profile preserves upstream release/source identity, resolved executable
paths, executable digests, exact banners and arguments. Executable digests are
checked again after each command. Caller-supplied tools are trusted programs;
version and digest recording are not publisher authentication or an OS sandbox.
Each WABT version/analysis command defaults to a 30,000 ms deadline. Set optional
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
WABT command. Set MCP `command_timeout_ms: 60000` for the same deadline.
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
heap constraint; increasing `max_output_bytes` cannot repair them. WABT reports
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
See [WABT provenance](https://github.com/morluto/rea/blob/main/third_party/wabt/README.md) and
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

## WebAssembly components

`inspect_wasm_component` / `inspect-wasm-component` decodes one explicitly
selected component-model binary in process. It needs no WABT or other tool, no
active binary target and no network, and it never instantiates or executes the
component or its embedded modules.

```bash
rea inspect-wasm-component /artifacts/component.wasm --json
```

```json
{
  "name": "inspect_wasm_component",
  "arguments": { "path": "/artifacts/component.wasm" }
}
```

The decoder admits only the preamble `00 61 73 6D 0D 00 01 00` (version `0xd`,
layer `1`). Its grammar is pinned to component-model
[`Binary.md` at `06e3db0`](https://github.com/WebAssembly/component-model/blob/06e3db039e38588e2643a9417bf5d03100feafde/design/mvp/Binary.md).
Other versions or layers return `unsupported_target` with the observed bytes. A
core module returns `unsupported_target` and points to `inspect_wasm_artifact`.

The result keeps the selected file's SHA-256 and size and an exclusive byte
range for every decoded entry. It lists:

- sections with their payload ranges and status;
- imports and exports, with name attributes (`implements`, `versionsuffix`,
  `external-id`) and extern types;
- type definitions, with component, instance and core module type declarations
  in the flat `type_scopes` list;
- embedded core modules, by range, SHA-256, header version and their import
  and export names only;
- core and component instances, aliases, canonical definitions and their
  options, the start function and value sections;
- the `component-name` section and other custom sections by name;
- nested components as further entries in `components`, linked by `parent`.

Every definition reports the index it defines in its sort. `lifts` trace each
canonical lift to the core export it wraps, and `lowers` trace each lower to its
component import and to the core module imports it is bound to.
`declared_by_module` says whether the module's own import or export section
declares that name; it is null when that interface was not decoded. Tracing
follows export re-aliases and aliases out of core and component inline-export
instances back to the defining entry.

`validation` is always `not_performed`. Decoding checks LEB128 encodings,
lengths, UTF-8 and opcodes, not type correctness, name uniqueness, index bounds
or the canonical ABI. A decoded component can still be invalid. Malformed
framing fails with `unsupported_target`, `failure_kind: "malformed"` and the
file offset, and keeps the file's SHA-256 and size as a partial observation. A
well-framed construct
the decoder does not handle, such as a GC core type, an unknown section or an
unknown opcode, is listed in `coverage.not_decoded` with its range and kind
`unsupported`. Decoding continues with the next section. Indices that later
definitions add to the affected sorts are null, because their positions are
unknown; earlier indices stay known and traceable. Malformed bytes inside an
embedded core module's interface or the `component-name` section are listed
with kind `malformed` instead, keeping the names read before them, and the
component itself is still decoded. `gated_features`
lists the feature gates of encodings actually present, such as `async` or
`fixed-size-list`.

The file limit is 8 MiB. Nested components are limited to 16 levels and nested
type declarations to 32. The decoder also bounds entries at 524,288 and the
representation of derived lift and lower relationships at 8 MiB. These
allowances bound decoder work. They are independent of the inline delivery
budget. Cancellation is checked between sections, and the decoder releases the
selected artifact through the shared file owner.

In an MCP session with Evidence retention and paging, a report above the inline
budget can return a summary with `delivery.next`. Follow that continuation to
page the complete report through `inspect_analysis_view`. With
`detail: "summary"`, use `normalized_result.parent_evidence_id` with the
`evidence-json` view. Sessions without retention or paging return complete
Evidence within the transport limit. `detail: "complete"` requests complete
inline delivery, subject to that limit. If it exceeds the limit in a retaining
session, use the returned `reported_limits.continuation` to page the report.

The CLI normally saves an oversized report in its private retained-Evidence
cache. Follow `delivery.next` when present or use `evidence_bundle.path` as an
`evidence-file` source. Use `--evidence_output PATH` to name the bundle:

```bash
rea inspect-wasm-component /artifacts/component.wasm --evidence_output ./component-evidence.json --json
```

`--no-retain` disables the automatic CLI cache. If the cache is disabled or
unavailable, `delivery.retained: "not-retained"` and `delivery.rerun` explain how
to recover the full report. See [Evidence retention and budgets](../../reference/limits-and-recovery.md#agent-result-budget).

## Compare core-module interfaces

Inspection adds producer-owned typed `interface` facts while keeping exact WAT
import/export forms. Function/tag signatures resolve type indices; table/memory
limits, memory page size and global value type/mutability remain explicit.
Unadmitted types (including GC reference signatures) retain null signatures and
issues. Exact decoded names retain escapes, empty names, BOM and punctuation.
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
without rereading the artifact and needs no active WABT toolchain. CLI accepts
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
or linking success. Comparison covers core modules; WebAssembly components and
canonical ABI relationships belong to their separate inspection workflow.

After building, run `REA_WABT_BIN_DIRECTORY=/absolute/wabt/bin node
scripts/verify-wasm-interface-comparison.mjs` for original-module comparison
through the compiled CLI and stdio MCP. It uses owned fixtures and WABT 1.0.42;
no WASM module is instantiated or executed.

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
