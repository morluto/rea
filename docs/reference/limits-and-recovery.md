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

For passive page captures, `compare_web_captures` accepts
`max_response_match_work` (CLI `--max-response-match-work`). The default of
100,000 units counts candidate fields and residual graph visits across all HTTP
request groups in the call. The maximum of 400,000 units bounds the synchronous
graph to 50,000 candidate response pairs before it allocates edges. The
`response_matching` result records the effective limit, charged work and any
unfinished comparison. If `recovery.action` is `increase_parameter`, retry the
same captures with a larger allowance. At the maximum, `compare_narrower_captures`
means recording shorter observation windows for the target activity. Other
proven changes remain available in the original result.

ADB package, process, directory, feature, and service listings apply `limit`
and `offset` after capturing the listing. The [ADB guide](../guides/android/adb-device-analysis.md#interpret-the-result)
describes coverage and how to continue.

The `api-surface`, `environment-manifest`, `environment-state` and
`environment-coverage` views of `inspect_analysis_view` accept
`view.max_projection_bytes`. `compare_static_and_observed_endpoints` and
`export_environment_bundle` accept it as `max_projection_bytes`, and
`environment-build` as `--max-projection-bytes`. It bounds the admitted capture,
retained facts and temporary work of one
[projection](../guides/web/web-network-captures.md): 96 MiB by default, 1 byte
through 1 GiB. A refusal names it in `details.limit` and omits
`required_value`, because projection stops at the first excess.

[`inspect_android_class` and `inspect_android_method`](../guides/android/android-analysis.md#apply-an-r8-proguard-mapping)
accept `mapping_limits` with `mapping_path`: `file_bytes` (default 64 MiB, at
most 256 MiB), `index_bytes` (default 128 MiB, at most 1 GiB) and
`projection_bytes` (default 8 MiB, at most 64 MiB). Only the file limit is
measured before the read, so only it reports `required_value`.

Frida process discovery applies `limit` and `offset` after enumerating the
selected device. It reports `total_processes` and `truncated`. Moving to another
page runs a fresh discovery on that device.

[`inspect_cargo_manifest`](../guides/data/cargo-manifests.md) accepts
`max_file_bytes` and `max_fact_bytes` per call. Each defaults to 32 MiB and
accepts 1 byte through 256 MiB. Adjustable refusals name the parameter in
`details.limit`. The file limit reports the observed length as `required_value`
when it fits within the accepted range. Larger files report `fixed_ceiling`
without a retry parameter. Fact collection stops at the first excess, so its
refusals omit `required_value`.

`inspect_api_contract` reports a fixed file-size ceiling above 32 MiB. It
also accepts `max_fact_bytes` for the estimated facts
retained by its OpenAPI or GraphQL inventory. It defaults to 32 MiB and
accepts 1 byte through 128 MiB. On refusal, adjust `max_fact_bytes` for the next
call. The full total is unknown because collection stops at the first excess.

`inspect_evtx_archive` walks every record but lists at most `max_records`
(default and maximum 20,000, which bounds retained Evidence) from the
zero-based `offset`. `page.total` counts every record and `page.next_offset`
continues; see the [event log guide](../guides/data/evtx-archives.md#page-through-the-records).

`inspect_nettrace` counts every event but lists at most `max_events` (default
and maximum 20,000, which bounds retained Evidence) from the zero-based
`offset`. `page.next_offset` continues. It lists at most 10,000 event types,
1,000 providers, 1,000 threads with lost events and 1,000 diagnostics. A
`listing-limit-reached` or `diagnostic-limit-reached` diagnostic reports a
shortened list. Totals still cover the whole file unless a
`tracking-limit-reached` diagnostic appears. REA tracks at most 100,000 event
types, 4,194,304 characters of their names and 100,000 capture threads. Entries
past those limits are left out and coverage is `partial`. The optional
`max_exception_payload_bytes` accepts 1 byte through 4 MiB and bounds the
source bytes examined for runtime exception payloads on the page. If a
payload exceeds the remaining allowance, its event reports
`byte-budget-exceeded` and retains the recorded offset and length.

`inspect_electron_fuses` accepts per-call `max_file_bytes` (default 1 GiB /
`1073741824` bytes, range `1..4294967296` bytes), `max_sentinels_per_slice`
(default `32`, range `1..4096`, per slice in universal binaries), and
`max_fuses` (default `65536`, range `1..262144`, decoded fuses across all
slices). If the file exceeds the selected budget but is at most 4 GiB,
`details.limit.required_value` gives the file size in bytes to pass as
`max_file_bytes` on the next call. For larger files, `details.refusal.kind`
is `fixed_ceiling` and the response omits `details.limit`. Choose a smaller
file. The two count budgets stop at the first excess and report
`details.limit` without `required_value`. See
[Electron fuse state](../electron-fuses.md#unknown-and-multiple-sentinels).

`inspect_gpu_code_objects` accepts per-call budgets `max_object_bytes` (default
and maximum 128 MiB), `max_work_bytes` (default and maximum 512 MiB, covering
payload input, decoded output, native-section reads, and AMDGPU note/structure
reads), `max_report_bytes` (default and maximum 16 MiB), `max_metadata_bytes`
(default and maximum 8 MiB), `max_structure_bytes` (default 16 MiB, up to
512 MiB), `max_parser_entries` (default and maximum 65,536),
`max_parser_visits` (default and maximum 262,144), and `max_token_bytes`
(default and maximum 65,536). Adjustable top-level refusals report
`details.limit` with `control_kind: "parameter"`. When a measured requirement
exceeds the parameter maximum, `details.refusal.kind` is `fixed_ceiling` and
the response omits `details.limit`. Per-object payload, metadata and visit
limits retain sibling observations with `inspection: "capacity"` naming the
budget. Recursive container and AMDGPU MessagePack nesting caps and the
128-token PTX single-parameter syntax limit remain fixed. See
[GPU code objects](../gpu-code-objects.md#work-and-limits).

Graph tools accept per-call traversal bounds (`max_depth` and `max_nodes` on
`get_call_graph` and `trace_call_path`).

`compare_functions` accepts `max_named_symbol_code_units` with
`include_normalized_views: true`: the code units each side's named-symbol
matching may examine (default 1,000,000, floor 1, maximum
`Number.MAX_SAFE_INTEGER`). It never refuses the comparison. Once either side
has spent it, a normalized view is `unknown`, and its limitations name the
parameter, its effective value and source, and the next call. It does not raise
the line diff of each view, which has its own per-call allowances:
`max_normalized_diff_edits` (line edits, default 10,000) and
`normalized_diff_timeout_ms` (default 100 ms, at most 2,147,483,647). Pseudocode
and assembly each get the full allowances, both have floor 1, and both need
`include_normalized_views: true`. A diff that stops leaves its view `unknown` with
both digests and the masking record. Within its time allowance only the edit
allowance can stop it, so the limitation names that parameter and says that
raising it does not raise `normalized_diff_timeout_ms`; once the time allowance
has passed it names both, since either may have stopped it. Each allowance that
may have stopped the diff comes with its effective value, source, default and
range, and the next call can raise it with no restart.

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
`inspect_elf_dependencies` accepts `max_file_bytes` (default 64 MiB, at most 512 MiB), `max_needed` (default 1,024, at most 1,048,576), `max_versions` (default 4,096, at most 1,048,576), `max_imports` (default 65,536, at most 4,194,304), and `max_dynamic_symbols` (default 262,144, at most 4,194,304, covering `.dynsym` entries and GNU hash decoding; omitting `required_value` when a chain walk stops at a lower bound), and the text scan/retained-text budget stays a derived allowance equal to the admitted image length. `inspect_elf_unwind_ranges`, `inspect_macho_function_starts`,
`inspect_apple_ips`,
`inspect_dwarf_units`, `inspect_native_initializers`, `inspect_pe_overlay`,
`inspect_pe_resources` (`max_entries`), `inspect_kernel_module`, `inspect_api_contract` (`max_file_bytes`, `max_fact_bytes`),
`compare_wasm_interfaces` (`max_interface_bytes`),
`trace_web_source_location` (`source_map_limits.*`),
`inspect_v8_code_cache` (`max_file_bytes`, `max_strings`) and
`inspect_erlang_beam` and `inspect_model_artifact` (`max_report_bytes`, `max_pickle_opcodes`,
`max_pickle_memo_entries`; see [model files](../model-artifacts.md#bounds-and-unsupported-inputs))
report it too. For `inspect_elf_unwind_ranges`, `max_text_bytes` (default 16 MiB, at most 256 MiB) bounds the symbol-name text decoded for one returned page; refusals report `details.limit` without `required_value` (decoding stops at the first excess), and callers can pass a higher `max_text_bytes`, request a smaller page `limit`, or page with `offset`. `inspect_erlang_beam` accepts `max_table_rows` (export,
import and lambda rows combined; default 65,536, at most 1,048,576).

`recover_protobuf_descriptors` reports `details.limit` for `max_descriptor_bytes`, `max_descriptor_depth`, `max_snapshot_bytes` and `max_metadata_representation_bytes`.

`inventory_managed_features` reports `details.limit` for `max_entries`, `max_text_bytes`, `max_snapshot_bytes` and `max_metadata_representation_bytes`.

`inspect_windows_minidump` reports `details.limit` for `max_file_bytes`,
`max_entries` and `max_name_bytes`. The name budget counts cumulative UTF-16LE
source bytes decoded for recorded module names.

`inspect_uniffi_library` reports `details.limit` for its per-call budgets (`max_file_bytes`, `max_entries`, `max_text_bytes` and `max_structure_bytes`).

`inspect_vsix_package` uses `max_xml_nodes` and `max_json_values` independently of the manifest byte budget. Both default to 1,048,576. The maxima are 1,572,864 XML nodes and 2,097,152 JSON values. A primary document over budget reports `details.limit` and the first excess in `details.reported_limits.lower_bound`. The total is unknown, so `required_value` is absent. See [VSIX limits and failures](../guides/managed/vsix-package.md#limits-and-failures).

`inspect_privacy_manifests` stops and reports `details.limit` when an app exceeds `max_entries` or `max_total_bytes`, because a partial read cannot show that a manifest is absent. A file over `max_manifest_bytes` or `max_executable_bytes` is left out and named with its budget, and the rest of the report stays.

`inspect_provisioning_profile` reports `details.limit` for adjustable per-call
budgets (`max_file_bytes`, `max_profile_bytes` and `max_entries`). When the
known requirement exceeds the parameter maximum, the refusal is
`fixed_ceiling` and omits `details.limit`. For example, a standalone profile
or a profile inside an IPA can use up to 16 MiB. Above that size, increasing
`max_profile_bytes` cannot admit it. An IPA executable over
`max_executable_bytes` leaves the profile in the result and names the budget
as the reason the entitlements were not compared.

`project_apple_application_graph` reads each property list and helper of `artifact_path` up to `max_declaration_bytes` (default 256 MiB, at most 1 GiB). A larger file does not stop the projection: its relationship stays `unknown` and names the parameter to raise.

`inspect_baml` reports `details.limit` for its per-call budgets (`max_file_bytes`, `max_records`, `max_elements` and `max_text_bytes`).

`inspect_python_pyc` reports `details.limit` for each of its per-call budgets (`max_file_bytes`, `max_objects`, `max_depth` and `max_string_bytes`). When a pyc limit is the product of two budgets (`max_objects` and `max_depth`), the refusal lists them in `details.related_parameters` instead.

`inspect_apk_signature` reports `details.limit` for its per-call budgets (`max_file_bytes`, `max_output_bytes`, `max_signing_block_pairs`, `max_v1_signature_entries`, `max_v1_signers`, `max_signers`, `max_lineage_nodes` and `max_scheme_elements`). Exact checks (`max_file_bytes`, `max_v1_signers` and the exact serialized `max_output_bytes` check) include `required_value`; early-stop scans and the conservative pre-materialization output estimate omit it. Omitted budget parameters stay omitted from Evidence `parameters`. See [APK signature schemes](../apk-signature.md#bounds-and-errors).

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
`inspect_pe_certificates`, `inspect_pe_unwind_ranges`, `inspect_cpp_classes`, `inspect_macho_function_starts`,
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
When the measured file size fits a JavaScript safe integer,
`details.reported_limits.observed_file_bytes` gives that size separately from
the read budget. The same field records the file size for `inspect_plist`,
`inspect_evtx_archive` and `inspect_nettrace` size refusals. A plist that grows
past its allowance during a read reports the size observed after the read.

Those readers also report `details.limit` for their per-call inventory budgets:
`inspect_pe_imports` `max_dlls`, `max_functions` and `max_text_bytes` (decoded
names, default 16 MiB, at most 256 MiB); `inspect_pe_load_config`
`max_callbacks`; `inspect_pe_unwind_ranges` `max_entries` (default 2,097,152, at
most 16,777,216; the declared count is its `required_value`);
[`inspect_cpp_classes`](../guides/native/cpp-classes.md) `max_records` (default
262,144, at most 4,194,304);
[`inspect_macho_function_starts`](../guides/native/macho-function-starts.md)
`max_entries` (default 2,097,152, at most 16,777,216). Its refusal can report
`required_value` when there is no readable starts table;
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
| `decompile_jvm_artifact`                                     | `diagnostic_bytes` 4 MiB of retained Vineflower stdout and stderr, at most 64 MiB                                                                                                             |
| `inspect_asset_catalog`                                      | `output_bytes` 64 MiB for each assetutil stream and the JSON retained across all catalogs, at most 128 MiB (the in-process decode bound)                                                      |
| `sample_windows_process`                                     | `output_bytes` 64 MiB of cumulative weighted sample output, at most 256 MiB (does not raise the fixed 64 MiB per-reply worker limit)                                                          |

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

AgentEnv guest-file admission derives its wire allowance from a quarter of the
current V8 heap, divided among three simultaneous answer copies. When the
base64 answer and file envelopes exceed it, `details.refusal.kind` is
`host_capacity`. Its `representation` is `wire`. The `effective_value` and
`required_value` count wire bytes. The `derivation` records the heap-quarter
source, observed bytes and copy count.
The refusal keeps `retry_class: "change_first"`. Restart REA with a larger
Node `--max-old-space-size` (or use it for the next CLI invocation), then retry
when the resulting allowance covers the answer. This is a launch-derived
capacity, not a fixed release ceiling or an `update_analysis_settings` control.
Incorrect guest size reports keep their separate correction guidance.

`measure_build_task` and `check_build_task` read the local task and verifier
files under the same allowance before starting a solve or recording.
For these reads, `representation` is `file`. The required size counts bytes
in the named file, before any encoding.
Sizes above JavaScript's safe integer range are exact decimal strings.
Choose a smaller exported bundle or restart REA with a larger Node heap.
Waiting for another analysis to finish cannot change this allowance.

Check the ASAR inventory error before raising a limit. When
`inspect_artifact` reports `details.format: "asar"`, `field: "header"` and
`failure_kind: "truncated"`, the declared header extends past the end of
the archive. Obtain a complete copy and retry. Raising
`asar.max_header_bytes` cannot restore missing bytes.

An ASAR budget refusal supplies `details.limit` with the exact setting,
effective value, units, bounds, scope, application point, `update_mode`,
`pending_restart` and, when known, required bytes and value source.
For example, if the reported setting is `asar.max_header_bytes` and
32 MiB covers the required size, call `update_analysis_settings` with:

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

`delivery.agent_result_budget_bytes` sizes the inline result. It defaults to
32,768 compact JSON bytes. Delivery facts estimate token counts at three
bytes per token. The budget applies to tools with a
`detail` selector when the caller omits `detail`, on MCP and the CLI; it is
the only size that chooses between complete and summary delivery. An MCP
session summarizes only when it retains Evidence, advertises
`inspect_analysis_view`, and admits its paging arguments. Otherwise it delivers
the complete Evidence when the transport budget allows it. Its launch seed, `REA_AGENT_RESULT_BUDGET_BYTES`, also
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
(count, default 1,024). A retained Evidence reference field takes three input
elements, including the field name. An `inspect_analysis_view` request with an
Evidence-file or retained source takes at least five, including `source` and
`view`. Use these options when the complete retry fits the allowance. If you
have the original bundle, the refusal names `import_evidence_bundle` when the
connection offers it and explains how to load it if needed. At smaller
allowances, reduce the request or restart REA with a larger allowance.

A tool result that would exceed REA's reserved
single-string limit reports the fixed allowance "The MCP response
single-string allowance" as `details.refusal` (`kind: "fixed_ceiling"`,
`unit: "code_units"`); neither the response budget nor the input element
allowance raises it, and its `narrowing` names the paging or export step that
fits the reply. A `resources/read` refusal is a protocol error that names the
crossed bound in its message and data instead. When paging cannot fit the
connection's input allowance, the refusal offers bundle export if the tool is
available and keeps the Evidence URI in its data.

When complete Evidence fits, REA returns it inline. For larger results,
the delivery facts describe how to recover the complete result:

- MCP retains the complete Evidence in the session. When the summary fits
  and the session can retain it, MCP returns `{"summary": …, "delivery": …}`.
  `summary` is the operation's summary view, the same record
  `detail: "summary"` returns, so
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
  delivery note says the summary could not be retained. The complete Evidence
  stays in the session. Use `details.reported_limits.agent_budget.next` to page
  it. `details.limit` names `delivery.agent_result_budget_bytes` with the
  effective value and its source.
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
- When replaying a paging request against an exported `evidence-file` or
  `inline` source, remove `retain_page`. Both `true` and `false` are
  rejected for these sources. Keep the same parent and follow
  `normalized_result.coverage.next_offset` until it is null.
  To reconstruct the parent from saved page replies in offset order, use
  `jq -j '.normalized_result.text' page-1.json page-2.json > parent.json`
  for a two-page result. Plain `jq -r` inserts a newline between pages.
  If the page boundary falls inside a JSON string, that newline makes the
  reconstructed record invalid.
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
  limit) gets no link, and a read of it is refused with `-32600`.
  `data.next` names a paging call or bundle export when the session offers
  that recovery. Bundle export requires a destination path. `data.constraint`
  names the limit it crossed:
  `receive-buffer` for the response budget, or `string-length` for REA's
  single-string limit, which no response budget raises. The link and the
  read use the same check.
- On the CLI, an over-budget result can include `summary` and `delivery`.
  When the summary exceeds the budget, the output omits `summary` and keeps
  the delivery facts and any bundle receipt. Follow `delivery.next` when
  present to page the complete record with `rea inspect-analysis-view`.
- Use `--evidence_output` to save complete Evidence at a chosen path. Without
  that option, the one-shot CLI normally saves it in its private
  retained-Evidence cache with `delivery.retained: "cache-file"`. A saved
  bundle's `evidence_bundle` receipt gives the path, size and `record_sha256`,
  the digest of the complete record inside the bundle. Composed commands
  also save the source records the bundle needs.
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
    over-budget Evidence instead. That session retention has its own
    allowance, one quarter of the V8 heap that the REA process had
    available when its session started, which `binary_session` reports as
    `maximum_representation_bytes` beside `retained_representation_bytes`.
    `reset_investigation` empties the retained records but keeps the
    allowance; only a larger process heap at the next start
    (`NODE_OPTIONS=--max-old-space-size=<MiB>`) raises it. A refusal's
    `requested_delta_bytes` counts the request only until it passes the
    remaining space, so it is a lower bound. A request that cannot fit even
    an empty investigation is refused with `retry_class: "change_first"`.
  - **Directory inputs:** if the cache resolves to the input directory or
    a directory inside it, the CLI skips automatic retention so the read
    does not change the input. Use `--detail complete` or choose an
    `--evidence_output` path outside the input to keep the full result.
  - **Fallback:** if the CLI saves no copy for a repeatable command, it
    reports `delivery.retained: "not-retained"`. The summary appears when it
    fits. `delivery.retention_failure` can explain why a save failed. Add
    `delivery.rerun.complete` (`["--detail", "complete"]`) to the original
    command to print the result inline, or add `delivery.rerun.retained`
    (`["--evidence_output", "<new-bundle-path>"]`) to save it. If a rerun
    cannot recover the result and the cache cannot save it, the CLI returns
    complete Evidence inline. A save that published the
    file but then failed (staging cleanup or cancellation) reports that
    failure and its cleanup state, as `--evidence_output` does; unfinished
    staging cleanup before commit likewise reports `cleanup_incomplete` with
    its remaining resources, and an oversized bundle whose post-write removal
    fails keeps its receipt, paging cursor, and `retention_failure`. The
    rerun arrays contain only recovery flags, so reuse the original inputs.

### Sources a complete one-shot result cites

A complete CLI result that fits the agent result budget is delivered as its own
record. When that record cites linked Evidence this invocation does not carry,
the delivery adds a sibling `source_closure` block, the same shape a failed
publication uses:

- `publication` is `not_published` when no standalone bundle was written.
  A saved analysis snapshot can still hold linked records.
- `records` stays empty and `omitted` names each cited identity, `not_inlined`
  when this invocation captured it without delivering it and `not_captured`
  when it never held it, such as a provider source the session released.
  `omitted_count` counts every identity and `omitted` lists up to 64 of them.
- When the command saves or reuses a snapshot, follow `recovery` to
  [export the snapshot Evidence](../getting-started/cli.md#use-snapshot-evidence-in-file-based-workflows)
  and check the cited IDs. Only records in that snapshot can be recovered
  this way. To save a new observation and its available sources, run the
  command with `--evidence_output <new-bundle-path>`. The result may differ.

The note sits next to the record. Its bytes count against the agent result
budget, while the record's bytes, Evidence ID and field paths stay the same.
If the note pushes an unfiltered result over budget, the CLI uses the
over-budget delivery described above.

**Filtering turns off automatic retention.** With
`--filter-output evidence_links` alone, the output contains IDs and drops the
note. Those IDs do not guarantee that the linked records were saved. Use
`--filter-output evidence_links,source_closure` to include the note when
present. To save the result and the available linked records, use
`--evidence_output <new-bundle-path>` even when filtering the printed output.

To use the result again, pass the complete, unfiltered `--json` document as
inline Evidence or save it as an `evidence-file` source. The reader separates
the note before authenticating the record. A record that already embeds every
source it cites, such as an `inspect-artifact` result, needs no note.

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
a failure. Input refusals the MCP SDK builds are budgeted the same way. CLI
analysis commands without `--detail`, such as `rea inspect-pcap-capture`,
budget their failures too; their successful results stay complete. A
refusal of any command's input is budgeted the same way. Add `--no-retain` to
print such a failure whole.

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

Ren'Py archive parsing enforces three representation allowances: a 64 MiB index
("The Ren'Py archive index byte allowance"), an estimated 256 MiB of parsed index
objects ("The Ren'Py archive index memory allowance") and 4,194,304 pickle steps
("The Ren'Py archive index step allowance"). This release has no runtime override for
them. See [Ren'Py archives](../guides/artifacts/renpy-archives.md).

Linux romfs parsing enforces five representation allowances: 64 nested
directory levels ("The romfs directory depth allowance"), 65,536 visited
headers ("The romfs entry count allowance"), 1,024 bytes per volume or entry
name ("The romfs filename byte allowance"), 16 MiB of aggregate expanded
logical, source and resolved hard link target paths ("The romfs expanded path
allowance"), and 16 MiB of
aggregate raw bytes for retained symlink targets ("The romfs symlink target
byte allowance"). This release has no runtime override for them.

Regular file bytes share `artifact_limits.expanded_bytes`. A complete romfs
inventory reports the total as `required_value`. With incomplete coverage,
`lower_bound` counts only regular files with a known size and an available
data range. Increasing the byte allowance cannot recover unvisited entries
or repair an invalid directory. See
[Linux romfs images](../guides/firmware/romfs-images.md).

Classic Mac OS PEF (`Joy!peff`) parsing refuses two representation allowances.
The PEF section count allowance is 256 sections. The PEF loader section read
allowance is 8388608 bytes (8 MiB). This release has no runtime override for
them. Inline loader arrays retain at most 256 imported libraries, 1024 imported
symbols, and 1024 exported symbols, recording omitted counts in metadata and
limitations. See [Classic Mac OS PEF containers](../guides/apple/pef-containers.md).

MetaTrader EX4 and EX5 inventory refuses a program declaring more than 65,536
resources at the MQL program resource record allowance, before the resource
table is read.
Each record becomes an inventory row, and real programs embed tens. This
release has no runtime override. See
[MetaTrader compiled programs](../guides/artifacts/mql-programs.md).

## Typed refusals

A producer that refuses a request types the refusal instead of leaving
recovery to the resource kind. The domain owner is
[`analysisRefusal.ts`](https://github.com/morluto/rea/blob/main/src/domain/analysisRefusal.ts).
It has four variants. Each one projects under `details.refusal` with the
`operation` the error is attributed to:

| Variant              | Producer fact                                                                                                                            | Projected fields                                                                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fixed_ceiling`      | `fixedAllowanceOptions(name, kind, { limit, unit, narrowing })`, or an artifact reader's `artifactFixedLimitFailure(allowance, outcome)` | `allowance`, `allowance_kind`, `limit`, `unit`, `narrowing`                                                                                         |
| `adjustable_budget`  | an `AnalysisSettingLimit`, or a `control_kind: "parameter"` limit, bound as `limit`                                                      | `control`, `setting` and `source` (settings only), `effective_value`, `unit`, `range`, `default_value` (parameters only), optional `required_value` |
| `host_capacity`      | an `AnalysisResourceConstraintError` option `hostCapacity` with the byte representation, both sizes, derivation and startup recovery     | `representation`, `effective_value`, `required_value`, `unit`, `derivation`, `recovery`, `applies_at`                                               |
| `ambiguous_selector` | `AnalysisInputError` option `ambiguousSelector: { field, candidates }`                                                                   | `field`, `candidates`                                                                                                                               |

Presentation is total over these variants. Typed refusal guidance takes precedence over authored `remediationAction`, and `limit` is mutually exclusive with a free-text `remediationAction` in resource-constraint error options (except for environment-controlled limits where the type permits an explicit remediation note). The variant names the recovery:
fixed ceilings and their narrowing step, the budget's control and range for the
caller's lifetime, a launch-derived host capacity and its restart recovery, or the selector field and its candidates. A resource refusal
never falls back to text about worker limits, the MCP transport, or doctor. An
ambiguous selector conforms to the input contract, so it does not ask the
caller to inspect the schema.

### Adjustable budget recovery

The recovery is generated from the refusal's facts only, never from earlier
calls. `required_value` is the smallest value that admits the refused request;
the refusal reports it, in `details.limit` and `details.refusal`, whenever the
producer measured it. A producer that knows only a lower bound, such as the
reads counted before a refusal, omits it and reports the bound in
`details.reported_limits`.

- A per-call control reads "Pass a larger `<parameter>` on the next
  `<operation>` call (at least `<required_value>`; range
  `<minimum>..<maximum>`), then retry."
- A per-call control backed by a registered setting is reported as that
  setting's limit with `parameter` and `source` (see
  [precedence](#precedence-and-lifetime)). Its recovery names both routes:
  the per-call argument for one large input, then the setting for repeated
  work, "To raise it for this session, set `<setting>` with
  update_analysis_settings." A one-invocation caller (the CLI) gets the
  setting's launch environment variable instead, or only the per-call route
  when the setting has none.
- A per-call control without a backing setting has only the per-call route.
- When the control is already at its maximum, or `required_value` is above it,
  the recovery asks for a narrower request instead.
- When a per-call control without a backing setting is above the largest value
  that fits, as with the `inspect_file_strings` window `length`, the recovery
  reads "Pass a smaller `<parameter>`" and gives the range that fits.
- On the CLI, the per-call step names the command's flag and command; MCP
  names the contract field and tool.

An environment control is not an adjustable budget. REA never raises a limit
on its own or retries a refused request automatically.

A measured exhaustion or occupied admission is not a refusal. It declares
`measuredExhaustion: true` and keeps the resource kind's recovery. The
`rea/typed-resource-refusal` lint rule rejects an
`AnalysisResourceConstraintError` that names none of these.

## Recovery text

The string the caller sees includes:

- the limit or setting name
- the effective value and unit
- the source when known (`default`, `setting`, `runtime`, or `request`)
- the default, the maximum, and the floor when the setting has one
- the next action, including where to set it ("in the environment that starts REA")
- whether a restart is required
- what the change does not raise

Distinguish an invalid configuration from a valid budget exhausted by work.
Preserve the configuration failure and its setting identity; apply the
[launch validation boundary](#invalid-launch-configuration) when describing
whether live repair is possible.

## What agents do

Use `details.limit` for a direct runtime update when it names an editable
setting with `scope: "rea-runtime"`. For `scope: "rea-invocation"`, set its
`environment` or `parameter` for a new invocation instead.
For a per-call control, pass at least `required_value` (when present) for
`parameter` on the next call; raise its backing setting instead when the same
limit keeps refusing work in this session. Follow `remediation.action` for
fixed and external controls.
Inspect settings only when bounds or application details are missing. Restart only when it says the value is
read at startup. A sentence that a control does not raise the limit is not a
request to change it.

- Dropped MCP connection: retry the call once only when it is safe to repeat
  or known not to have started. If it may already have changed the target, or
  it fails again, tell the user and ask them to restart the MCP client. Do not
  start with `rea doctor`
  ([#6353](https://github.com/morluto/rea/pull/6353)).
- REA could not start its connection: retry once. If it fails again, tell the
  user and ask them to restart the MCP client, then run `rea doctor`. Do not
  retry a startup that returns the same unchanged result: tell the user REA
  could not start, ask them to restart the MCP client, then run `rea doctor`.
- Unexpected process-command failure: do not repeat the command. Tell the user
  the reported reason and ask them to check the scenario or capture files it
  read; if they are valid, report the failure with its diagnostics. Doctor does
  not check process commands.
- `cleanup_incomplete`: the operation is not retryable. Retry that exact
  cleanup owner, named in `details.resources`, and wait until it confirms
  release before admitting new work on those resources
  ([#6357](https://github.com/morluto/rea/pull/6357)).
- `resource_constraint` for capacity, when `retryable` is true: wait for the
  active admission to finish, then retry within the reported limits. Do not
  restart REA to free the slot.
- `configuration_invalid`: when MCP remains available and the failure belongs
  to a curated provider-local setting, inspect and set a valid runtime override.
  Otherwise correct the named setting in the environment that starts REA, then
  start REA again. Run `rea doctor` for the
  `runtime-configuration:` check. Re-run `rea setup` for that client when the
  setting is on the registration allowlist, then reconnect so the new process
  sees it.
- `invalid_request`: follow the specific recovery and reported issue. Inspect
  the schema or CLI help when the input violates the contract or the response
  asks for `inspect_input_contract`. A valid selector can instead require a
  different choice, such as selecting a reported address; an inventory miss
  does not establish that the target lacks the item. Do not repeat the
  unchanged call when the response says it cannot succeed unchanged.

A restart is required to adopt a changed launch environment or registration.
The curated runtime settings above require no REA restart. It is not the first step for a transient
MCP drop, a capacity wait, or retained cleanup.

## Adding a runtime setting

1. Identify the enforcing owner and the real resource constraint. A hardcoded
   limit becomes an `REA_` runtime setting with a default, a floor, and a
   maximum. Its errors name the setting, the effective value, the source, and
   the range. A fixed ceiling is the exception and needs a stated format,
   protocol, or representation reason; that error names the limit and the
   effective value. A registry entry must not advertise authority REA lacks.
2. Define the value type and named numeric bounds with the domain owner. Add the
   ID and metadata to `analysisSettings.ts` and `analysisSettingDefinitions.ts`.
   Reuse those bounds in runtime validation, launch parsing, and error metadata.
   Choose the application point and provider/operation associations from actual
   consumers; a shared control need not apply to every provider.
3. If there is a launch seed, add its parser and appropriate configuration/doctor
   validation. Decide whether an invalid value blocks the runtime or only the
   provider. Add it to setup's `SELECTED_REGISTRATION_SETTINGS` when it should
   be forwarded; runtime editability does not automatically propagate it.
4. Thread the shared reader through every applicable composition path. Resolve
   the effective value within the accepted operation, honor explicit arguments,
   and preserve their omission in Evidence. Keep availability checks consistent
   with execution. A worker heap request must not be described as a measured
   process memory limit.
5. Enforce the value at its resource boundary and construct structured limit
   facts there. Preserve those facts through shared error projection and copies.
   Check cache reuse, lowered admission, transient failures, and retained cleanup
   against the same ownership rules.
6. Update the public contracts and affected guides, then regenerate catalogs
   and packaged skill metadata using the repository commands. Keep externally
   owned and fixed controls in the separate inspection constraints, not in the
   editable registry. Validate both store semantics and a public recovery path.

## Tests and verification

Cover the unset default, accepted overrides, rejected floor/maximum values,
and invalid syntax through the owning parser and configuration boundary.
[`regexMatchingDeadline.test.ts`](https://github.com/morluto/rea/blob/main/src/config/regexMatchingDeadline.test.ts)
is one example. Assert error codes, setting IDs, values, units, provenance,
application points, and resulting behavior. Check that adapters deliver the
canonical recovery guidance, with independent assertions for its underlying
facts. Avoid freezing prose or deriving all expected values from the same
registry used by the implementation; either can hide the wrong failure.
See [test design](../development/testing.md#test-design-and-pruning) for the assertion policy.

Runtime checks cover atomic validation, stale writes, reset, runtime isolation,
accepted-operation snapshots, and explicit argument precedence. Public MCP
acceptance must reject an oversized ASAR, raise admission, and successfully
retry the same complete archive on the same connection. Lowering admission must
also refuse previously cached headers. The real Ghidra timeout verifier checks
recovery after a live update without replacing its session. Also cover invalid
provider-local launch configuration, repair/reset availability, default and
custom composition paths, and preservation of structured limits through error
copies. Gates used to overlap work and updates need bounded acknowledgements
and release/join in `finally`.

The [verification report](../verification/runtime-analysis-settings.md) separates
public MCP checks, simulated provider coverage, real Ghidra execution, and
measured task costs. It does not establish real-provider behavior for every
editable setting or active worker telemetry.

## Artifact reader admission

If a refusal includes `details.reader_limit`, check `can_increase` before
retrying. A `required_value` is the known requirement for this limit.
A `lower_bound` is the minimum observed so far, and a later read can require
more. If neither is available, the requirement is unknown. For example,
to pass `artifact_limits.expanded_bytes` of 25, use
`--artifact-limits '{"expanded_bytes":25}'` in the CLI or
`"artifact_limits":{"expanded_bytes":25}` in the MCP arguments.
Keep the complete input. Changing the output page size does not raise a
reader limit.

`inspect_artifact` and `extract_artifact` accept per-format controls in
`artifact_limits`. For the complete list of groups and keys, check the
advertised input schema or the
[artifact reader limit definitions](https://github.com/morluto/rea/blob/main/src/domain/artifactReaderLimits.ts).
A group applies when recognition or inventory encounters its format.
The reader rejects unknown keys and uses the format's defaults for omitted
values. See [.NET bundles](../dotnet-bundles.md),
[Node SEA](../node-sea.md), [Godot PCK](../godot-pck.md),
[Bun standalone](../bun-standalone.md), [Deno compile](../deno-standalone.md),
[wxapkg](../wxapkg.md), [ar](../guides/artifacts/ar-archives.md),
[Java runtime images](../guides/artifacts/jimage-runtime-images.md),
[.NET resource sets](../guides/managed/dotnet-resources.md), [tar](../tar-archives.md),
[Android sparse images](../guides/firmware/android-sparse-image.md),
[Android vbmeta](../guides/firmware/android-vbmeta.md),
[media asset headers](../media-asset-headers.md),
[Android DTBO partition images](../android-dtbo.md),
[UBI images](../guides/firmware/ubi-images.md) and
[Kubernetes audit logs](../guides/artifacts/kubernetes-audit-logs.md) for format semantics.

For [Android dynamic partition images](../guides/firmware/firmware-analysis.md#inventory-android-dynamic-partitions),
`artifact_limits.android_super_image` bounds the declared metadata slot
count and byte reservation, and the total table records examined across
copies. The defaults are four slots, 2 MiB, and 8,192 records.

`artifact_limits.ubi_image` bounds the physical eraseblock size search window
and static-evidence span (`eraseblock_bytes`, default 16 MiB, range 1 byte to
64 MiB) and the physical eraseblock count (`eraseblock_count`, default 262,144,
range 1 to 1,048,576). A refusal reports `details.reader_limit` for that
parameter; within its maximum (`can_increase: true`), raise it on the next
call to retry without restarting REA. The static payload CRC budget
remains derived from twice the admitted image length.

`artifact_limits.auditd_log.file_bytes` and
`artifact_limits.kubernetes_audit_log.file_bytes` set the largest audit log
admitted. Both readers stream the file. The default is 4 GiB and the maximum
is the largest safe integer. An `adjustable_budget` refusal names the control in
`details.refusal.control` and reports the measured size in `required_value`.
Set that control to the reported size to admit the file on the next call.

`artifact_limits.kubernetes_audit_log.line_bytes` sets the largest audit JSON
record inspected from the log (default 4 MiB, range 1 byte to 16 MiB). The
inventory reports the effective value and counts larger complete lines as
capacity skips. Their contents are unexamined and their event, stage, and verb
facts are unknown. To inspect them, raise the allowance on the next call or
select a log with smaller records.

[`artifact_limits.swf`](../guides/artifacts/swf-artifacts.md#limits) bounds
the source and normalized movie sizes, top-level tag count, binary-data
occurrence count, and total SymbolClass payload bytes.

[`artifact_limits.ext4`](../guides/firmware/ext4-images.md#limits) bounds the
directory records, directory bytes, path bytes and block-map bytes read from an
ext2, ext3 or ext4 image. [`artifact_limits.erofs`](../guides/firmware/erofs-images.md#limits)
does the same for an EROFS image. [`artifact_limits.qt_rcc`](../guides/native/qt-resources.md#limits)
bounds the entries, table bytes and path bytes of Qt resources.

`artifact_limits.expanded_bytes` selects aggregate plaintext work for ZIP, Bun,
SEA, PCK, Qt resources, ISO 9660, ext4, EROFS, Deno, wxapkg, Java runtime images, tar, macOS flat `.pkg` (including
`Scripts`/`Payload` cpio archive decoding and scaled cpio member and path-byte
allowances, plus `Distribution`/`PackageInfo` metadata decoding and scaled
metadata record and XML-node allowances), Android sparse image and Android DTBO
readers (every DTBO row is charged, including rows that share one payload),
MetaTrader EX4 and EX5 readers (every resource record is charged, including
records that share one payload), FIT readers (every image is charged, including
images linked to one range by `image-data`), NSO
segment decompression, bFLT gzip decompression (which is also capped at a
fixed 128 MiB in-memory inflation ceiling), and the decoded bodies of
[compressed Flash movies](../guides/artifacts/swf-artifacts.md#limits),
including repeated readable logical occurrences. For CWS (zlib) and ZWS
(LZMA), the required body size is the declared movie length minus the
eight-byte SWF header. Stored FWS movies have no expansion charge. All
three formats also obey `artifact_limits.swf.movie_bytes`. Amiga Hunk does not use
`artifact_limits.expanded_bytes`; its entries are stored ranges of the admitted
file. Omission retains each archive's encoded-size-derived default.
The `artifact_limits.dotnet_bundle.expanded_bytes` setting controls .NET
bundle expansion independently. If reading stops before the last manifest
entry, `details.reader_limit.lower_bound` includes the entry that exceeded
the budget. A refusal on the last entry reports `required_value` instead.

When a reader admits a declared total of stored member bytes, a refusal
reports `boundary: capacity`. This includes each Android DTBO payload and
the declared output length of an Android sparse image. Work that charges
decoded copies, such as byte-swapped Nintendo 64 images, or measures
inflating output, such as tar, reports `boundary: memory`. Both use the
same `artifact_limits.expanded_bytes` setting. Use `reader_limit` to
distinguish an exact retry size from a lower bound.

The Bun standalone, Node.js SEA, Deno standalone, wxapkg, ISO 9660, ext4, EROFS and Qt resource readers
count the declared bytes of readable members before returning entries. ISO 9660
counts files in every directory of the selected tree and skips interleaved
contents it cannot read. Two entries that share a stored range both count.
If the total exceeds the budget, `reader_limit.required_value` gives the byte
count needed to retry the listing. Directory, path and metadata limits can
stop the listing before the total is known.

Mega Drive and Genesis ROM inventory admits a linear image of at most 8 MiB
(`The Mega Drive ROM byte ceiling`, 8388608 bytes) and an SMD copier dump of
at most 512 blocks of 16 KiB plus the 512-byte copier header (`The Mega Drive
SMD block ceiling`). Both are fixed format ceilings. This release has no
runtime override. See
[Sega Mega Drive ROMs](../guides/firmware/mega-drive-roms.md).

Lua precompiled chunk inventory admits a file of at most 32 MiB
(`The Lua bytecode chunk byte ceiling`) and refuses a prototype tree beyond
65,536 prototypes (`The Lua chunk prototype allowance`), 64 levels of nesting
(`The Lua chunk prototype nesting allowance`) or 8 MiB of generated prototype
paths (`The Lua chunk prototype path allowance`). All four are fixed format or
representation ceilings with no runtime override. The aggregate instruction
bytes also count toward `artifact_limits.expanded_bytes`. See
[Lua precompiled chunks](../guides/artifacts/lua-bytecode.md).

`artifact.member_count` (launch seed `REA_ARTIFACT_MEMBER_COUNT`, default
100,000, range 1 to 2,147,483,647) is the session default for the per-call
member counts `bun.module_count`, `dotnet_bundle.entry_count`,
`node_sea.asset_count`, `deno.vfs_entries`, `zip.member_count`, `ar.header_count`, and
`dotnet_resources.resource_count` and `dotnet_assembly.resource_count`. An explicit `artifact_limits`
field wins for that call; otherwise the runtime override, then the launch
seed, then the default applies (see [precedence](#precedence-and-lifetime)).
A refusal at one of those fields also reports `details.limit` as that
setting's limit, with the field as `parameter` and the value's `source`, so the
recovery names both routes: the field for one large artifact, then
`update_analysis_settings` (or the launch seed for a CLI invocation) for
repeated work. When a non-default session value applies, inventory and
extraction report the resolved `effective_limits` even if the call selected no
`artifact_limits`. Other reader fields are per-call only. Flutter APK
inventory, Playwright trace import, SAZ decoding, PyTorch checkpoint
inspection, and JVM debug inspection of a JAR use this session setting
to admit central-directory records. A refusal reports the effective count
as `artifact.member_count`, with `parameter` unset. Raise the count with `update_analysis_settings`, or correct
`REA_ARTIFACT_MEMBER_COUNT` for a CLI process. Android JNI library inventory
uses the same session count. When that count stops the scan, the report stays
partial and names that count, the unexamined remainder, and recovery through
`update_analysis_settings` or `REA_ARTIFACT_MEMBER_COUNT`.
`inspect_analysis_settings` includes this setting for `identify_flutter_build`,
`inspect_dart_aot`, `inspect_playwright_trace`, `inspect_web_network_capture`,
`inspect_android_jni_bindings`, and `inspect_jvm_debug_metadata`.

Flutter APK, Playwright trace and PyTorch checkpoint inspection derive a
fixed ZIP expansion allowance from the archive size. When declared member
sizes exceed it, `details.reported_limits.max_expanded_bytes` gives the
allowance. A complete count gives `required_expanded_bytes`. If the reader
stopped before the last entry, `expanded_bytes_lower_bound` gives the
minimum seen so far. Raising the member count does not change this allowance.
A ZIP decoder window refusal names its own ceiling and recovery.

For `artifact_limits.expanded_bytes`, Godot PCK reports the total of all
validated plaintext member declarations, including repeated ranges. ZIP
can stop before reading every directory entry. If it stops early,
`details.reader_limit.lower_bound` includes the first member that would
exceed the budget. More members may follow, so a retry at that value can
still fail. A refusal at the final entry reports `required_value` instead.
Stored tar reads, gzip tar decoding and streamed XAR decoding in macOS
packages also report `lower_bound` when a chunk exceeds the remaining
allowance. The count includes that chunk. The reader stops before delivering
it, so the final size is unknown. The two fields are mutually exclusive.
A lower bound above the supported maximum rules out a larger budget.

Failures preserve `details.reader_limit` with the exact parameter, effective
value, units, supported range, required value when known, next-call scope and
`can_increase`. `update_mode` is `parameter`: the caller selects the value on
the next call, and `update_analysis_settings` does not accept it.
`pending_restart` is false. Web-network capture budgets use the same mode.
When `can_increase` is true, raise that field and retry the same
complete artifact. At the supported maximum, or when the required representation
exceeds it, the failure is not retryable by increasing that budget; inspect the
declared dimensions and input validity, or explicitly choose a suitable reader.
Summary, pagination and
selected extraction do not bypass producing admission. Intrinsic format,
safe-integer, path validity and runtime representation constraints remain fixed.

Evidence parameters retain the exact selected object, including omission or
`{}`. When an object was selected, inventory and extraction report the resolved
`effective_limits`; summaries preserve those facts. These are accepted policies,
not process-memory telemetry or a claim that every format reader ran. Complete
source identities and graph manifests remain content-addressed independently
of delivery selection. No partial extraction is claimed on admission failure.
