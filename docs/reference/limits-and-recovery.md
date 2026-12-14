# Analysis settings, limits, and recovery

Use this guide to inspect and change REA analysis budgets, and to recover from
a resource limit. See the [MCP contracts](mcp-contracts.md#editable-analysis-settings),
the [limit inventory](rea-limit-inventory.md), and the
[verification report](../verification/runtime-analysis-settings.md).

## Runtime settings through MCP

`inspect_analysis_settings` lists the curated settings, their current and launch
values, source, bounds, application point and relevant operation names. Filters
by exact setting IDs, provider or operation intersect. An operation must be an
advertised tool name or an operation a setting lists; any other name is refused
as `invalid_request`, while a tool with no editable settings returns an empty
list. Inspection marks active worker values as `not_observed` and distinguishes
known server limits from unknown client deadlines and receive buffers.

`update_analysis_settings` accepts an atomic `changes` array. Each entry names
an exact `setting` and either `action: "set"` with a schema-validated `value`, or
`action: "reset"`. Reset restores the launch value. `expected_revision` is an
optional compare-and-set guard; conflicts and duplicate keys change nothing.
An unchanged write does not advance the revision.

The revision tracks override state, not only effective numeric values. Setting
an explicit override equal to the launch value still changes its source to
`runtime` and advances the revision. Reset removes that override, even if the
effective number stays the same. Validation, revision checks, and duplicate-key
checks all happen before publishing the replacement snapshot; a rejected batch
cannot partially apply. Clients coordinating writes can supply
`expected_revision`; without it, valid updates apply to the current state.

### Precedence and lifetime

Where a setting supports an explicit per-call argument, precedence is:

1. The caller's explicit argument.
2. The accepted operation's runtime override.
3. Valid launch configuration, where that setting has an environment seed.
4. The built-in default when launch configuration is absent.

An invalid launch value does not fall through to the built-in default. Preserve
omitted caller arguments in Evidence: resolving an internal default must not
rewrite the request as though the caller supplied it. `null` is the explicit
unbounded value for `ghidra.decompile_timeout_seconds`; it is not a substitute
for an unknown or omitted value elsewhere.

A write does not extend active work, relaunch a provider, clear retained
cleanup, or invalidate successful Evidence.

Expanded ASAR listing admission defaults to 64 MiB and has its own launch seed,
`REA_ASAR_MAX_LISTING_BYTES`. Raising `asar.max_header_bytes` alone cannot admit
expanded paths and entries that exceed this separate budget. The listing bound
uses exact safe-integer byte accounting; the host heap and transport constraints
remain independent. A lower runtime value is enforced on the next listing even
when the archive header was already examined.

Ghidra value-flow controls default to 3,000 operations, 64 inputs per operation,
and 12,000 edges. They accept positive Java integer counts and use the respective
`REA_GHIDRA_VALUE_FLOW_MAX_OPERATIONS`,
`REA_GHIDRA_VALUE_FLOW_MAX_INPUTS_PER_OPERATION`, and
`REA_GHIDRA_VALUE_FLOW_MAX_EDGES` launch seeds. Truncation names the exhausted
control. Completed Evidence remains accessible, but a new function dossier is
observed with the accepted controls instead of replaying an earlier projection.

`ghidra.instruction_search_max_instructions` bounds the instructions one
`search_instructions` page examines and truncates instead of refusing; see
[Ghidra instruction search](../providers/ghidra-provider.md#instruction-search).

The native decompiler payload control is separate from those projections and
from decompile time. Its launch seed is
`REA_GHIDRA_DECOMPILE_MAX_PAYLOAD_MIB`. Accepted explicit values are 1..2047 MiB:
the supported Ghidra implementation shifts that value into a signed integer byte
capacity. Omission or runtime `null` keeps the provider's own default; REA does
not guess that default from a different provider version. Changing payload
options takes effect before the next native decompile.

### Per-call resource policies and selection

An agent can also use controls declared directly by an operation. These do not
require a runtime setter or restart. Keep omitted fields omitted in Evidence;
report the resolved policy separately where needed. See the owning guides for
[Apktool string pages](../guides/android/apktool-resource-analysis.md),
[source maps](../guides/web/web-source-location.md),
[historical captures](../guides/web/web-network-captures.md),
[JavaScript precision](../guides/javascript/javascript-application-graph.md),
[managed inspection](../guides/managed/managed-code-analysis.md),
[ADB listings](../guides/android/adb-device-analysis.md),
[Android class search](../guides/android/android-analysis.md), and
[Frida capture](../guides/runtime/frida-instrumentation.md).

ADB package, process, directory, feature, and service listings apply `limit`
and `offset` after capturing the listing. The [ADB guide](../guides/android/adb-device-analysis.md#interpret-the-result)
describes coverage and how to continue.

Frida process discovery applies `limit` and `offset` after enumerating the
selected device. It reports `total_processes` and `truncated`. Moving to another
page runs a fresh discovery on that device.

`inspect_evtx_archive` walks every record but lists at most `max_records`
(default and maximum 20,000, which bounds retained Evidence) from the
zero-based `offset`. `page.total` counts every record and `page.next_offset`
continues; see the [event log guide](../guides/data/evtx-archives.md#page-through-the-records).

`inspect_gpu_code_objects` accepts per-call budgets `max_object_bytes` (default
and maximum 128 MiB), `max_work_bytes` (default and maximum 512 MiB, covering
payload input, decoded output, native-section reads, and AMDGPU note/structure
reads), `max_report_bytes` (default and maximum 16 MiB), `max_metadata_bytes`
(default and maximum 8 MiB), `max_structure_bytes` (default 16 MiB, up to
512 MiB), `max_parser_entries` (default and maximum 65,536),
`max_parser_visits` (default and maximum 262,144), and `max_token_bytes`
(default and maximum 65,536). Top-level refusals report `details.limit`
(`control_kind: "parameter"`), per-object payload/metadata/visit limits retain
sibling observations with `inspection: "capacity"` naming the budget, and
recursive container/AMDGPU MessagePack nesting caps and the 128-token PTX
single-parameter syntax limit remain fixed ceilings; see
[GPU code objects](../gpu-code-objects.md#work-and-limits).

Graph tools accept per-call traversal bounds (`max_depth` and `max_nodes` on
`get_call_graph` and `trace_call_path`).

`inspect_elf_notes` and `inspect_elf_debug_link` refuse a file above
`max_file_bytes`, a decoded section-name table above it, a streamed
`candidate_path` above `max_candidate_bytes` (default 4 GiB minus 1 byte, up to
`Number.MAX_SAFE_INTEGER`, retaining image linkage on refusal), or more notes than
`max_entries` with `details.limit` naming that field
(`control_kind: "parameter"`), its effective value, default and range. `inspect_il2cpp_metadata`
accepts `max_file_bytes` (default and maximum 256 MiB), `max_output_bytes`
(default and maximum 64 MiB), and with `binary_path`: `max_binary_bytes`
(default and maximum 1 GiB), `max_structure_bytes` (default 16
MiB, up to 512 MiB), `max_native_index_bytes` (default 1 GiB),
`max_native_type_text_bytes` (default and maximum 64 MiB),
`max_native_candidates` (default and maximum 65,536), and
`max_module_array_candidates` (default 64, up to 4,096); each refusal reports
the same kind of limit. See
[IL2CPP metadata](../il2cpp-metadata.md#native-method-addresses).

`inspect_devicetree`, `inspect_windows_shortcut`, `inspect_kernel_build_config`,
`extract_firmware` and `inspect_byte_entropy` report the same parameter limit for
their per-call budgets (`max_file_bytes`, entry, depth and decoded-byte budgets,
`max_output_bytes`/`max_output_files`, and `block_size` or `length`).
`inspect_devicetree` bounds its estimated decoded representation with
`max_decoded_bytes` (default 32 MiB, at most 256 MiB).
`inspect_elf_dependencies`, `inspect_elf_unwind_ranges`, `inspect_macho_function_starts`,
`inspect_apple_ips`,
`inspect_dwarf_units`, `inspect_native_initializers`, `inspect_pe_overlay`,
`inspect_pe_resources` (`max_entries`), `inspect_kernel_module`, `inspect_api_contract` (`max_file_bytes`),
`compare_wasm_interfaces` (`max_interface_bytes`),
`trace_web_source_location` (`source_map_limits.*`),
`inspect_v8_code_cache` (`max_file_bytes`, `max_strings`) and
`inspect_erlang_beam` and `inspect_model_artifact` (`max_pickle_opcodes`,
`max_pickle_memo_entries`; see [model files](../model-artifacts.md#bounds-and-unsupported-inputs))
report it too. The per-page symbol-name text allowance of `inspect_elf_unwind_ranges` is a fixed allowance (`details.refusal.kind` `fixed_ceiling`); its `narrowing` asks for a smaller page `limit` or paging with `offset`. `inspect_erlang_beam` accepts `max_table_rows` (export,
import and lambda rows combined; default 65,536, at most 1,048,576).

`recover_protobuf_descriptors` reports `details.limit` for `max_descriptor_bytes`, `max_descriptor_depth`, `max_snapshot_bytes` and `max_metadata_representation_bytes`.

`inventory_managed_features` reports `details.limit` for `max_entries`, `max_text_bytes`, `max_snapshot_bytes` and `max_metadata_representation_bytes`.

`inspect_uniffi_library` reports `details.limit` for its per-call budgets (`max_file_bytes`, `max_entries`, `max_text_bytes` and `max_structure_bytes`).

`inspect_baml` reports `details.limit` for its per-call budgets (`max_file_bytes`, `max_records`, `max_elements` and `max_text_bytes`).

`inspect_python_pyc` reports `details.limit` for each of its per-call budgets (`max_file_bytes`, `max_objects`, `max_depth` and `max_string_bytes`). When a pyc limit is the product of two budgets (`max_objects` and `max_depth`), the refusal lists them in `details.related_parameters` instead.

### Native table structure budget

`inspect_elf_unwind_ranges`, `inspect_macho_function_starts`, `inspect_kernel_module`, `inspect_elf_debug_link`,
`inspect_dwarf_units`, `inspect_binary_hardening`, `inspect_native_initializers`,
`inspect_gpu_code_objects` and `inspect_native_exports` accept `max_structure_bytes` (CLI
`--max-structure-bytes`, 64 bytes to 512 MiB, default 16 MiB). It bounds one
header, section, load-command or ELF dynamic-directory table read, and,
separately, the section names decoded from the section-name table, before the
decoded records are allocated. A refusal is a `memory` resource constraint
whose `details.limit` names `max_structure_bytes`, its effective value, range
and default; `details.reported_limits.boundary` is `max_structure_bytes`.
`max_file_bytes` does not raise it. `inspect_elf_debug_link` still counts
decoded section names against `max_file_bytes` as well. For `inspect_binary_hardening` it
covers the ELF header tables, section names and dynamic table; Mach-O load
commands keep the Mach-O command reader's own limit, and the PE headers it reads
are bounded by the PE format. `inspect_binary_hardening` also accepts
`max_table_entries` (CLI `--max-table-entries`, 1 to 1,048,576, default
65,536) for ELF `PT_DYNAMIC` entries, ELF dynamic symbol counts, and Mach-O
`LC_SYMTAB` symbol scans; an ELF dynamic table above `max_table_entries`
reports `details.limit` with `required_value`.

For `inspect_native_exports` it also bounds the ELF dynamic, symbol and version
tables located through PT_DYNAMIC. For `inspect_native_initializers` it also
bounds Android APS2 packed relocation tables (both compressed input bytes and
equivalent unpacked REL/RELA work).

`inspect_go_binary`, `inspect_rust_binary` and `inspect_il2cpp_metadata` accept
it for their ELF directory, Mach-O load commands, and PE optional headers and
section tables (`inspect_il2cpp_metadata` requires `binary_path`).

`inspect_rust_binary` also accepts `max_wasm_sections` (WebAssembly sections
walked; default 65,536, at most 16,777,216). The walk stops at the first excess,
so the refusal reports no `required_value`.

`inspect_native_exports` also accepts `max_entries` (export rows and declared
symbol counts; default 262,144, at most 4,194,304) and `max_text_bytes` (name and
version text retained across rows; default 16 MiB, at most 256 MiB). A table
whose declared count exceeds `max_entries` reports that count as
`required_value`; the text budget stops at the first excess and reports no
`required_value`.

### Static reader read allowance

`inspect_pe_imports`, `inspect_pe_resources`, `inspect_pe_load_config`,
`inspect_pe_certificates`, `inspect_pe_unwind_ranges`, `inspect_macho_function_starts`,
`inspect_binary_hardening` and
`inspect_native_exports` bound the bytes they read, not the file size.
`max_file_bytes` (CLI `--max-file-bytes`) counts each positional read of
headers, directory tables and the ranges they reference. Defaults are 64 MiB
(256 MiB for exports), with a floor of 64 bytes and a maximum of 512 MiB. The
one streaming pass that hashes the file for its identity is not counted.

An exhausted allowance is a `capacity` refusal. `details.limit` has
`control_kind: "parameter"`, `parameter: "max_file_bytes"`, the effective
value, the bounds, the default and `applies_at: "next_call"`, and
`details.reported_limits.required_read_bytes` holds the reads needed so far.
It is a lower bound, since later reads depend on structures not yet decoded, so
the limit reports no `required_value`. Raise `max_file_bytes` and retry;
`update_analysis_settings` does not change it.
The identity pass has a fixed whole-file ceiling: 4 GiB minus one byte for the
PE readers and `inspect_macho_function_starts` (their file offsets are 32-bit),
and 512 MiB for hardening and exports. A file above it is a `file-size`
refusal naming that fixed allowance, which `max_file_bytes` does not raise.

Those readers also report `details.limit` for their per-call inventory budgets:
`inspect_pe_imports` `max_dlls`, `max_functions` and `max_text_bytes` (decoded
names, default 16 MiB, at most 256 MiB); `inspect_pe_load_config`
`max_callbacks`; `inspect_pe_unwind_ranges` `max_entries` (default 2,097,152, at
most 16,777,216; the declared count is its `required_value`);
`inspect_macho_function_starts` `max_entries` (default 2,097,152, at most
16,777,216; the combined start and data-in-code count is its `required_value`);
and
`inspect_pe_resources` `max_entries` and `max_metadata_bytes` (the complete
result, default 8 MiB, at most 256 MiB).

### Producer limits

Operations with an owned producer accept an optional
`producer_limits` object (CLI `--producer-limits`, as JSON text). Each field is
a positive safe integer that overrides one default for this call only; omitted
fields keep their defaults, and no restart is needed. Tighter inherited OS
limits still apply, and these fields do not raise parser, protocol or transport
limits. Each operation accepts only the fields it enforces; any other key is
rejected.

| Field                 | Bounds                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `input_bytes`         | The selected input copied for the producer                                                                                           |
| `output_bytes`        | Retained producer output: combined stdout and stderr where no `diagnostic_bytes` is offered; the reply file for pwntools and EVM     |
| `diagnostic_bytes`    | Retained process diagnostics; for pwntools, stdout and stderr combined. A stdout overflow is raised here, not through `output_bytes` |
| `command_timeout_ms`  | Wall-clock deadline for each owned command                                                                                           |
| `address_space_bytes` | The producer's address-space ceiling                                                                                                 |
| `file_bytes`          | The largest file the producer may write                                                                                              |
| `cpu_seconds`         | The producer's CPU time                                                                                                              |

| Operations                                                   | Fields and defaults                                                                                                                                                                           |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inspect_packet_capture`, `decode_signal_recording`          | `input_bytes` 32 MiB, `output_bytes` 4 MiB, `command_timeout_ms` 30000, `address_space_bytes` 1 GiB, `file_bytes` 64 MiB, `cpu_seconds` 30                                                    |
| `inspect_packet_fields`                                      | No `input_bytes`; `output_bytes` 32 MiB, `command_timeout_ms` 30000, `address_space_bytes` 1 GiB, `file_bytes` 64 MiB, `cpu_seconds` 30                                                       |
| `inspect_signal_decoders`                                    | No `input_bytes`; `output_bytes` 4 MiB, `command_timeout_ms` 30000, `address_space_bytes` 1 GiB, `file_bytes` 64 MiB, `cpu_seconds` 30                                                        |
| `inspect_binary_layout`, `inspect_recorded_crash` (pwntools) | `input_bytes` 32 MiB (or `REA_PWNTOOLS_MAX_INPUT_BYTES`), `output_bytes` 64 MiB, `diagnostic_bytes` 1 MiB, `address_space_bytes` 3 GiB, `file_bytes` follows `output_bytes`, `cpu_seconds` 30 |
| `inspect_evm_interface`                                      | `input_bytes` 4 MiB, `output_bytes` 16 MiB, `diagnostic_bytes` 1 MiB, `address_space_bytes` 3 GiB, `file_bytes` follows `output_bytes` (16 MiB), `cpu_seconds` 30                             |
| `inspect_rust_binary`                                        | `input_bytes` 2 GiB, `output_bytes` 8 MiB. Dependency JSON uses `max_compressed_dependency_bytes` (1 MiB), `max_inflated_dependency_bytes` (8 MiB) and `max_dependency_inflate_ratio` (64)    |
| `inspect_sqlite_database`                                    | `input_bytes` 2 GiB (the database and WAL copied to the private snapshot)                                                                                                                     |
| `inspect_pcap_capture`                                       | `input_bytes` 2 GiB (the streamed capture snapshot), `output_bytes` 8 MiB of combined stdout and stderr per TShark JSON pass, at most 128 MiB (the fixed decoded-JSON allowance)              |
| `decode_android_resources`                                   | `output_bytes` 4 MiB of retained `apktool d` stdout and stderr, at most the JavaScript string limit                                                                                           |
| `inspect_asset_catalog`                                      | `output_bytes` 64 MiB for each assetutil stream and the JSON retained across all catalogs, at most 128 MiB (the in-process decode bound)                                                      |

#### Session default for producer output

`inspect_packet_capture`, `decode_signal_recording` and
`inspect_signal_decoders` share one session-adjustable default for
`producer_limits.output_bytes`: the registered setting `producer.output_bytes`
(launch seed `REA_PRODUCER_OUTPUT_BYTES`, default 4 MiB, range
1..9007199254740991 bytes). Change it with `update_analysis_settings`, for
example `{"changes":[{"setting":"producer.output_bytes","action":"set","value":16777216}]}`;
it applies to the next operation without restart. An explicit
`producer_limits.output_bytes` on a call wins over the setting, then the runtime
override, then the launch seed, then the default. An output refusal reports the
setting's limit with `parameter: "producer_limits.output_bytes"` and the
`source` of the value in force, so its recovery names both the per-call field
and the setting. `inspect_packet_fields` keeps its own 32 MiB glossary default
and is not covered by the setting. `decode_android_resources` and
`inspect_asset_catalog` use the same setting. While it is unset they keep
their own defaults (4 MiB and 64 MiB). An explicit runtime value or
`REA_PRODUCER_OUTPUT_BYTES` supplies the omitted field and is clamped to each
producer's maximum (the JavaScript string limit, and 128 MiB). A per-call
`producer_limits.output_bytes` still wins and is rejected above that maximum.

`inspect_rust_binary` bounds cargo-auditable dependency JSON with three
per-call parameters (CLI `--max-compressed-dependency-bytes`,
`--max-inflated-dependency-bytes`, `--max-dependency-inflate-ratio`). The
admitted inflated length is the smaller of `max_inflated_dependency_bytes` and
`max_dependency_inflate_ratio` times the consumed compressed length. Allocation
starts before that length is known, so it uses the stored extent, including PE
file-alignment padding. A refusal is an `adjustable_budget` whose
`details.limit` names the parameter that stopped the parse. `required_value` is
the measured section length, inflated length, or ratio when that measurement
finished; an allocation that stops first omits it. `producer_limits` does not
raise these parameters. Omitted fields keep the defaults above.

The pwntools and EVM operations take their wall-clock deadline from a separate
argument (`pwntools_timeout_ms`, `timeout_ms`) instead of `command_timeout_ms`.
Packet and signal results report the effective values as `limits`, where an
inherited OS ceiling can appear as `0`. When packet, signal, pwntools, Rust,
pcap, SQLite, Apktool or assetutil work exhausts a budget, `details.limit` carries `control_kind: "parameter"`,
`parameter: "producer_limits.<field>"`, `minimum: 1` and
`applies_at: "next_call"`, as described under [failure and retry](#failure-and-retry);
the other producers name the field to raise in their remediation. A pwntools
input refused by the runtime, launch or built-in `pwntools.max_input_bytes`
ceiling keeps that setting's limit instead. If the caller set the ceiling
through `producer_limits.input_bytes`, the parameter limit is used, and its
`default_value` is the ceiling that applies when the field is omitted. When
omitting it would fail configuration, no default exists and the setting limit
is reported. A pwntools memory allocation failure carries no
`details.limit`, whether it comes as a structured reply or as the bridge's
reserved exit: an allocation failure does not prove that
`producer_limits.address_space_bytes` was exhausted. Its message states the
selected allowance, and its remediation names the producer limits to review.

The same accepted policy must reach acquisition, parsing, worker requests,
serialization, cached-result admission and generated consumers where those
stages exist. Desktop state views and emitted AgentEnv Python share one policy;
delivery pagination never substitutes for producer selection. Capture limits
must be selected before an experiment: another experiment cannot recover bytes
that were dropped from a previous live observation.

Overrides belong to one REA runtime, survive target close/open, and disappear
when REA exits. Connections sharing that runtime share its overrides. No files,
ambient environment, registrations or upstream software are edited. Overrides
are runtime-wide, not scoped to a target or an individual connection.

### Failure and retry

An ASAR admission error supplies `details.limit` with the exact setting,
effective value, units, bounds, scope, application point, `update_mode`,
`pending_restart` and, when known, required bytes and value source. The agent can immediately call:

```json
{
  "changes": [
    { "setting": "asar.max_header_bytes", "action": "set", "value": 33554432 }
  ]
}
```

Then retry the same full-archive request once work and cleanup have settled.
No preliminary inspection or source subset is required. The setter does not
retry automatically. If an explicit per-call value caused the failure, correct
that argument; raising a runtime default cannot override it.

The resource owner constructs `details.limit` from the registry plus the budget
it actually enforced. Metadata includes `agent_editable: true`,
`scope: "rea-runtime"`, `update_mode`, and `pending_restart`. `update_mode`
is `runtime` when `update_analysis_settings` can change the active value,
`restart` when this process keeps the value it started with, and `parameter`
when the budget is adjustable through a per-call argument. Its `source` records
whether the reported value came from a request or a default. An explicit `analysis_timeout_ms`,
`max_heap_mb`, or `command_timeout_ms`, plus artifact reader limits and
web-network capture budgets, use `parameter`. `pending_restart` is false when
that reported value is the one this process is using. Optional
`required_value`, `source`, and `parameter` fields are supplied only where known
or applicable. Do not infer a source because a value happens to equal a default.
Error copying, attribution, redaction, and delivery must preserve these facts.
Human-readable remediation explains the same failure; clients should not need
to parse that sentence to identify an editable setting.

A deadline controlled by something other than a registered setting reports
`details.limit` with `control_kind` instead of `setting`.
`control_kind: "parameter"` names the per-call contract field in `parameter`
(`native_command_timeout_ms`, `native_ui_deadline_ms`,
`pwntools_timeout_ms`) and applies on the next call. It carries its
`effective_value`, `unit`, `minimum`, `maximum` and `default_value`, and
`required_value` when the producer measured the smallest value that admits the
refused request. Services and their remediation text name only that field. A
CLI command adds `cli_flag`, the option that sets the field on that command,
from its own field-to-flag binding, and its recovery names that option and
command in place of the field and tool; MCP results do not carry it.
A completed or partial result can record the same reference, for example a
`limit` in a web bundle `unknowns` entry for a script that reached its
`analysis_timeout_ms` deadline. That reference is part of the result and its
Evidence identity, so the CLI never adds to it. Instead, the CLI renders the
flags in its own `--full-output` envelope as `meta.cli_controls`, a map from
each recorded contract field to the option that sets it on that command. The
bare result is the record itself and gains no CLI field.
`control_kind: "environment"` names the `environment` variable REA reads when
it starts (`REA_SWIFTC_COMPILE_TIMEOUT_MS`): `applies_at` is `next_startup`,
or `next_invocation` for a one-shot invocation. Both carry `effective_value`,
`unit`, `minimum`, `maximum` and `default_value`. `update_analysis_settings`
changes neither. A limit without `control_kind` is a registered setting.

Read `update_mode` to see whether the setter can change the active value, and
`pending_restart` to see whether a configured value is waiting. A configuration
error for a Windows ChangeTime setting carries `update_mode` on
`details.settings`. Its rejected value does not establish an accepted pending
configuration, so `pending_restart` is omitted.

An inspected setting whose launch value is invalid and which has no runtime
override likewise omits `pending_restart`: it has no accepted configured value
to classify. Setting a valid runtime override reports `pending_restart: false`;
resetting it restores the invalid launch state and the omission.

`scope` and `applies_at` describe a continuing caller, such as an MCP
connection. A one-shot invocation, such as a CLI command, has released its
provider session and exited its runtime before its caller reads the failure,
so its adapter projects with an explicit `"invocation"` caller lifetime.
`details.limit` then keeps every other field and reports
`scope: "rea-invocation"`, `applies_at: "next_invocation"` and the launch
`environment` seed when one exists. `agent_editable: true` still holds, because
the caller chooses that environment value or per-call `parameter` for the new
invocation; `update_mode: "runtime"` and `pending_restart: false` mean the
reported value is active in this process. `update_mode: "restart"` means
`update_analysis_settings` does not change it. `update_mode: "parameter"` means
the budget is adjustable through a per-call argument; `source` identifies where
the reported value came from. A producer keeps guidance that holds only while its caller retains the
session, such as "the Ghidra session remains usable" or a same-session runtime
update, in `continuingCallerGuidance`; the shared presentation adds it only for
a continuing caller. The producer's own message and remediation must stay true
after the session is released. A composed error records each embedded child
failure through `childFailureDiagnostics`, which snapshots it at composition
for both lifetimes when they differ, so cleanup history keeps its state and
the final projection selects the caller's form. Failures retained inside
Evidence keep the continuing form, so CLI and MCP Evidence stay identical.

Cache policy is part of enforcement. Successful reusable analysis can survive
a budget update. Transient Ghidra decompile failures remain uncached so a raised
deadline can recover on the same Program. Admission checks still apply to reused
data: lowering an ASAR limit must reject a cached oversized header. Neither
raising a limit nor clearing a transient analysis failure authorizes skipping
cleanup or changing the identity of the provider session.

### Invalid launch configuration

Launch validation has two relevant boundaries. Settings validated by global
configuration parsing can prevent REA from starting; an MCP setter cannot
repair a server that is not running. Correct the launch environment or
registration, use `rea doctor` for its configuration checks, and start REA again.

Provider-local validation can leave MCP available. For example, an invalid
`REA_JADX_OPERATION_TIMEOUT_MS` is inspectable with `source: "invalid"`, a
`configuration_error`, and omitted `value` and `launch_value`. A valid runtime
override repairs the effective JADX timeout without editing that launch seed.
Inspection then reports the runtime value while retaining the launch error.
Reset exposes the invalid launch state again; it does not repair or replace it
with the built-in default. Provider availability and execution must resolve the
same effective setting so readiness changes along with repair and reset.
`REA_NATIVE_MATCHING_REPRESENTATION_BYTES` is validated the same way, by
`match_native_functions` alone.

## Agent result budget

`delivery.agent_result_budget_bytes` is a delivery budget, not an admission
limit. It defaults to 32,768 compact JSON bytes. Claude Code moves MCP
results above 25,000 tokens out of context, and dense JSON (addresses,
digests, identifiers) measured about 2.9 bytes per token there, so the
default is about 11,000 tokens: under half the cap, with room for the
delivery facts. Token figures in delivery facts use an estimate of 3 bytes
per token, not a tokenizer measurement. The budget applies to tools with a
`detail` selector when the caller omits `detail`, on MCP and the CLI; it is
the only size that chooses between complete and summary delivery. An MCP
session summarizes only when it retains Evidence and advertises
`inspect_analysis_view`, which pages the summary; otherwise it delivers the
complete Evidence. Its launch seed, `REA_AGENT_RESULT_BUDGET_BYTES`, also
sets it for one-shot CLI invocations; an invalid seed leaves delivery
unbudgeted (complete, as before) rather than falling back to the default,
and settings inspection reports it. The stdio frame limit,
`REA_MCP_MAX_RESPONSE_BYTES`, stays a separate transport safety net.

Each of these refusals binds the limit it enforced. A tool result above the
stdio response budget reports `details.limit` with
`control_kind: "environment"` and `environment: "REA_MCP_MAX_RESPONSE_BYTES"`
(its effective value, 10 MiB floor, range and `applies_at: "next_startup"`).
An MCP argument bag above the input element allowance reports
`control_kind: "environment"` and `environment: "REA_MCP_MAX_INPUT_ELEMENTS"`
(count, default 1,024). A tool result that would exceed REA's reserved
single-string limit reports the fixed allowance "The MCP response
single-string allowance" as `details.refusal` (`kind: "fixed_ceiling"`,
`unit: "code_units"`); neither the response budget nor the input element
allowance raises it, and its `narrowing` names the paging or export step that
fits the reply. A `resources/read` refusal is a protocol error that names the
crossed bound in its message and data instead.

When complete Evidence fits, it is delivered inline as before. When it does
not, the complete result remains intact. Delivery can be withheld when its
summary exceeds the budget or cannot be retained:

- MCP retains the complete Evidence in the session and returns
  `{"summary": …, "delivery": …}`, the shape the CLI prints. `summary` is the
  operation's summary view, the same record `detail: "summary"` returns, so
  its identity holds wherever a summary is accepted. `delivery` carries
  `budget_bytes`, `budget_source`, the range, `complete_bytes`,
  `estimated_complete_tokens`, `evidence_id`, `retained`, `next` (the exact
  `inspect_analysis_view` call that pages the complete record) and a `note`
  with the recovery. Both are in `structuredContent`, and the one text block
  is its serialization, so the facts reach the model whether its client
  forwards only `structuredContent` (Codex, VS Code) or only text (Gemini
  CLI, LangChain). Each budgeted tool's output schema admits this result.
- When the summary exceeds the budget or cannot be retained, MCP returns a
  `resource_constraint` error instead. For a retention failure, the
  delivery note says the summary could not be retained. The complete Evidence is still retained,
  and `details.reported_limits.agent_budget` carries the same delivery facts,
  including `next`, so the next call pages the record within the budget.
  `details.limit` names `delivery.agent_result_budget_bytes` with the
  effective value and its source. The CLI prints the delivery facts without the summary, and `--evidence_output`
  or the retained-Evidence cache still holds the complete Evidence that
  `delivery.next` pages.
- `inspect_analysis_view` with view
  `{kind: "evidence-json", offset, limit}` pages the exact JSON text of the
  retained record in UTF-16 code units. It is the recovery every client can
  follow. Joining every page in offset order
  reproduces it exactly, and no page splits a surrogate pair. With a retained
  source, add top-level `retain_page: false` to every paging request to avoid
  using investigation storage for page records. The response still carries the
  same page Evidence, parent ID, and next offset. Omit the option when you want
  to reference the page itself as a retained record. With `limit`
  omitted, each page is the largest whose view Evidence (the page text with
  its identity, subject, source and coverage, measured as delivered) fits
  the effective agent result budget, up to 1,048,576 code units, so `next`
  and every page after it fit for any characters. When that Evidence alone
  exceeds the budget, as a very long subject path can at the minimum, each
  page holds one character and exceeds the budget rather than stopping.
  An explicit `limit` counts code units, up to 1,048,576, and is not sized
  to the budget. The producer's own views (`managed-members`, `inventory`
  and so on) select facts more cheaply.
- For clients that read MCP resources, the summary also carries a
  `resource_link` to `rea://evidence/<evidence_id>`, named
  `complete-evidence`, whose `size` is the complete record's UTF-8 JSON
  bytes. `resources/read` returns the record's exact JSON in one read, the
  same text the cursor pages. The `rea://evidence/{evidence_id}` template
  appears in `resources/templates/list`, not `resources/list`, and reads any
  record the session retains. An ID the session does not retain (unknown,
  from another session, or cleared by `reset_investigation`) is refused with
  `-32602`. A record whose escaped read is too large for one response on
  the connection (`REA_MCP_MAX_RESPONSE_BYTES`, or REA's single-string
  limit) gets no link, and a read of it is refused with `-32600` and
  `data.next`, the cursor. `data.constraint` names the limit it crossed:
  `receive-buffer` for the response budget, or `string-length` for REA's
  single-string limit, which no response budget raises. The link and the
  read use the same check. Claude Code 2.1 shows the link
  to the model as one line, about 70 tokens, and never reads it by itself;
  when the model reads it, Claude Code saves a large read to a file and
  shows a preview.
- The CLI with `--evidence_output` prints
  `{"summary", "evidence_bundle", "delivery"}`, whose `delivery.next` names
  the bundle as an `evidence-file` source.
- Without `--evidence_output`, the one-shot CLI keeps the complete Evidence
  in its private retained-Evidence cache and prints the same three fields,
  with `retained: "cache-file"`. `evidence_bundle` gives the bundle file's path
  and size, and `record_sha256`, the digest of the complete record it holds
  (the file is the bundle around that record, so its own digest differs). `delivery.next` pages it with
  `rea inspect-analysis-view`, so the analysis never has to run again.
  Composed commands keep the source records the bundle needs, as they do
  for `--evidence_output`.
  - **Location:** `rea/evidence` under the user cache directory
    (`~/Library/Caches` on macOS, `XDG_CACHE_HOME` or `~/.cache` elsewhere).
    The directory is created `0700` and must be a real directory the user
    owns, never a symbolic link; files are created exclusively as `0600` by
    the Evidence bundle writer.
  - **Key and lifetime:** each file is named by the SHA-256 of the complete
    bundle's canonical JSON, including captured source records and caller
    paths that semantic Evidence IDs leave out. The separate
    `record_sha256` receipt still hashes only the complete parent record.
    A repeat with the same bundle reuses the file and never rewrites it. A repeat run, or a
    `rea inspect-analysis-view` read of the file, renews its age. Each
    retention removes records unused for 7 days, then the least recently
    used until the cache fits `delivery.cli_retained_evidence_bytes`
    (default 268,435,456 bytes, launch seed
    `REA_CLI_RETAINED_EVIDENCE_BYTES`), skipping any record used since it
    was listed. A record or bundle larger than the cache is not kept.
  - **Opt out:** `--no-retain` for one run, or
    `REA_CLI_RETAINED_EVIDENCE_BYTES=0` for every run that environment
    reaches. An invalid seed also retains nothing, and settings inspection
    reports it. The MCP server ignores this setting: its session retains
    over-budget Evidence instead.
  - **Directory inputs:** if the cache resolves to the input directory or
    a directory inside it, the CLI skips automatic retention so the read
    does not change the input. Use `--detail complete` or choose an
    `--evidence_output` path outside the input to keep the full result.
  - **Fallback:** when nothing is kept (opted out, too large, a cache path
    that holds a value marked sensitive, or the save failed), the CLI writes
    nothing and prints `{"summary", "delivery"}`
    with `retained: "not-retained"`. `delivery.retention_failure` says why a
    save failed, and `delivery.rerun` gives the arguments to add to the
    original command as argv arrays: `complete` (`["--detail", "complete"]`)
    and `retained` (`["--evidence_output", "<new-bundle-path>"]`). The
    analysis never fails because of retention. A save that published the
    file but then failed (staging cleanup or cancellation) reports that
    failure and its cleanup state, as `--evidence_output` does; unfinished
    staging cleanup before commit likewise reports `cleanup_incomplete` with
    its remaining resources, and an oversized bundle whose post-write removal
    fails keeps its receipt, paging cursor, and `retention_failure`. Caller inputs are never
    echoed, since they can carry access credentials; the note names both.

A failure's `details.partial_observation`, when it is the complete
Evidence of work that finished before the failure, gets the same decision
with the budget the rest of the failure leaves. When it fits, it is delivered as
before: inline, or on MCP as a `retained-evidence` reference when the
session retained it. When it does not fit, it is replaced by its summary
view, and `details.partial_observation_delivery` carries the same delivery
facts as a successful result. On MCP the session retains the complete
partial Evidence, `next` pages it, and a `resource_link` to it follows
the error text when one read can deliver it. On the CLI, `--evidence_output`
publishes it and `next` names the bundle. Without `--evidence_output`, it is
retained in the same private cache as a successful over-budget result
(`retained: "cache-file"`), with `details.diagnostics.evidence_bundle`
reporting its `path`, `bytes`, and `record_sha256` and `next` paging that
file. When retention is off (`--no-retain` or
`REA_CLI_RETAINED_EVIDENCE_BYTES=0`) or fails, nothing is written and `rerun`
names the arguments to add (with `retention_failure` when a write failed);
cancelled failures do not write to the cache.

Every failure is then held to the same budget. A failure whose text is
still larger, for example one whose partial observation is an artifact
inventory rather than Evidence, is retained whole as Evidence
(`mcp_tool_error` in the MCP session, `cli_command_error` in the CLI's
private cache) and replaced by a bounded summary. The summary keeps the
code, category, retry, recovery and remediation, and every detail field
that fits, smallest first. `details.omitted_details` names the detail fields
left out, `details.truncated_fields` names the message or remediation text
that had to be shortened, and `details.failure_delivery` carries the
delivery facts, whose `next` pages the retained failure with
`inspect_analysis_view`. On MCP, a `resource_link` to it follows the error
text when one read can deliver it. A failure is delivered complete when
the caller chose `detail: "complete"` (CLI `--detail complete` or
`--filter-output`), when the run was cancelled, or when it cannot be
retained or paged (CLI retention off or failed): the budget never withholds
a failure. Input refusals the MCP SDK builds are budgeted the same way.

Recovery: pass `detail: "complete"` (CLI `--detail complete`) for everything
inline on one call, or raise the setting for the runtime with
`update_analysis_settings`. An operation without a summary view, or with no
retained session, keeps complete delivery.

## Keep a fixed ceiling honest

A fixed ceiling is the exception. Keep one only for a stated format, protocol,
or representation reason.

Inspection's separate
[constraints](https://github.com/morluto/rea/blob/main/src/server/analysisSettingsConstraints.ts)
describe operator-owned, external, and fixed controls. REA can report its
configured response budget and parent heap limit; client deadlines and receive
buffers remain explicitly unknown. These are not entries accepted by the
runtime setter. Raising a worker heap request cannot raise the parent heap,
and raising a provider deadline cannot make the client wait longer.

The failure names the limit and the effective value. Say this release has no
runtime override, and name what does not raise it. Do not invent a setting.

Every fixed ceiling a refusal declares (`fixedAllowanceOptions`,
`fixedProducerInputAllowance`, `artifactFixedLimitFailure` or an inline
`fixedAllowance`) is listed in
[`fixed-ceiling-registry.json`](https://github.com/morluto/rea/blob/main/scripts/verify/fixed-ceiling-registry.json)
under its file and allowance, with its class and reason: `format`,
`protocol`, `representation`, `derived` (grows with the admitted input or
another control), `forwarding` (relays a ceiling declared elsewhere), or
`pending` with the issue that tracks giving it a control.
`npm run lint` runs `scripts/verify/fixed-ceilings.mjs`, which fails on an
unregistered declaration and on a stale entry. A resource or admission limit
is not a fixed ceiling: give it a setting or per-call parameter and report
`details.limit`. The same script counts refusals whose only recovery is an
authored `remediationAction`, with no `limit`, `fixedAllowance` or
`measuredExhaustion`, against `scripts/verify/untyped-budget-refusal-baseline.json`;
that count may only shrink, and `--shrink-baselines` lowers it
([#14234](https://github.com/morluto/rea/issues/14234)).

A Nintendo 64 ROM above 64 MiB (67,108,864 bytes) is refused as the fixed
allowance "The Nintendo 64 ROM size allowance" (`n64.rom_bytes`). Retail
cartridge masks stop at 64 MiB (512 Mbit). The reader refuses the file before
swapping its bytes. This release has no runtime override.
`artifact_limits.expanded_bytes` does not raise it. A v64 or n64 dump also
counts a decoded copy of each member toward `artifact_limits.expanded_bytes`.

JSON values stop at `MAX_JSON_DEPTH` (1000) in
[`jsonValue.ts`](https://github.com/morluto/rea/blob/main/src/domain/jsonValue.ts):
"JSON value exceeds maximum nesting depth of 1000. This release has no runtime
override."

Amiga Hunk inventory stops at fixed allowances: 64 MiB for the file, 1024
hunks (and 1024 object units), 65536 relocations in one hunk, 65536 relocation records (distinct kind and target pairs) across the file (a separate relocation-record allowance), and 65536 bytes of resident-library,
hunk, symbol and object-file unit names. A larger table is a fixed ceiling, not a partial
inventory. The reader loads an admitted file in one read: Hunk blocks carry no
index, so each block's offset is known only after the one before it is walked,
and the 64 MiB file allowance is the memory bound. This release has no runtime override. See
[Amiga Hunk executables](../guides/native/amiga-hunk-executables.md).

XML syntax refuses element depth above 1024 (`xml-element-depth`) in
[`xmlDocument.ts`](https://github.com/morluto/rea/blob/main/src/domain/xmlDocument.ts).
saxes walks the open-element stack for every start tag, so an unbounded
document is quadratic work before a later format guard runs. 1024 is above the
desktop XML view cap of 494 and the plist nesting cap of 128, so those later
guards still see a document they accept. This release has no runtime override.
Callers see the fixed allowance "The XML element depth allowance" (1024
levels). A provider that still holds the parse failure also reports
`details.reported_limits.boundary` `xml-element-depth`. A deeper document
fails at the syntax check and does not reach the plist nesting limit.

Image4 DER parsing refuses four representation allowances. The Image4 DER depth
allowance is 32 levels. The Image4 DER element allowance is 4096 elements. The
Image4 property allowance is 256 properties. The Image4 string allowance is
4096 bytes. This release has no runtime override for them. A payload octet
string counts as one element and is not loaded to measure it. See
[Image4 containers](../guides/apple/image4-containers.md).


Classic Mac OS PEF (`Joy!peff`) parsing refuses two representation allowances.
The PEF section count allowance is 256 sections. The PEF loader section read
allowance is 8388608 bytes (8 MiB). This release has no runtime override for
them. Inline loader arrays retain at most 256 imported libraries, 1024 imported
symbols, and 1024 exported symbols, recording omitted counts in metadata and
limitations. See [Classic Mac OS PEF containers](../guides/apple/pef-containers.md).
