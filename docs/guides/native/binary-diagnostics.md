# Offline binary diagnostics

`inspect_binary_layout` / `inspect-binary-layout` answers what an explicit
file contains: section/segment layout, original symbols/relocations, static
linkage names and mitigation indicators. It works without an active Hopper,
Ghidra or IDA target. CTF is one possible use; crash triage, compatibility and
ordinary binary inspection use the same modular capability.

## Bring your own engine

Real verification covers **Linux x64** hosts and **EXEC/DYN/REL** objects in
these profiles: ELF64 x86-64, ELF64 little-endian AArch64, ELF32 i386, ELF32
little-endian ARM and ELF32 little- or big-endian MIPS. Other machines, classes
and byte orders, including big-endian ARM, return `unsupported_target`. Other
hosts, including Linux arm64, return `capability_unavailable` naming the
detected host before any target is read. Provide an absolute
Python executable whose environment already contains unchanged pwntools 4.15.0,
pyelftools 0.33 and Unicorn 2.1.2:

```sh
REA_PWNTOOLS_PYTHON=/absolute/isolated-env/bin/python \
  rea inspect-binary-layout ./selected.elf --json
```

```json
{
  "name": "inspect_binary_layout",
  "arguments": { "path": "/artifacts/selected.elf" }
}
```

REA never installs Python, packages or GDB, changes a user init file, launches
the selected object as a host process, or requests runtime library resolution. The Python process
uses isolated mode and an owned cache. Exact upstream profiles are recorded in
[upstream provenance](https://github.com/morluto/rea/blob/main/third_party/pwntools/README.md).

The adapter skips pwntools kernel configuration and version discovery: those
memory-content scans supply none of this report's fields. Ordinary `IKCFG_ST`
data is not interpreted as a kernel-config request, and virtual zero-filled
LOAD tails are reported from their headers without materializing them for that
scan. GOT/PLT inference and the advertised static mitigation indicators still
use the pinned upstream implementations. Header-table file ranges are checked
before dependency seeks. Structural inventory and the convenience-map engine
still parse the snapshot separately; eliminating that remaining duplication
requires preserving the upstream GOT/PLT and mitigation facts.

The layout profile returns `unsupported_target` for `SHF_COMPRESSED` string,
symbol, relocation or dynamic metadata sections before upstream convenience-map
decoding. Their logical names and entry coordinates cannot be read from the
compressed file bytes. Other compressed payload sections remain opaque.

## Interpreting results

- Artifact path, SHA-256 and size identify original selected bytes. All parsing
  reads an owned stable snapshot; the original is unchanged.
- Addresses, offsets, lengths and flags are hexadecimal strings. A linked
  address is not a runtime address. Runtime load base remains null. A zero
  EXEC/DYN entry means absent; a relocatable entry is not applicable.
- Each symbol retains its table and entry index. Its reported value can mean
  undefined, alignment, absolute value, no address, unknown section index,
  section offset, TLS offset or linked virtual address. Duplicate names remain
  separate entries. SHN_XINDEX remains unresolved in the selected upstream
  representation; its external index table is not silently treated as resolved.
- Relocatable objects have section-relative relocations and no executable entry
  claim. Signed REL/RELA relocation addends are decimal strings. Packed RELR
  tables retain full original bytes and upstream-decoded offsets as derived
  evidence, with per-offset packed-word locations and implicit addends unknown.
  Overall relocation inventory completeness remains unknown.
  A relocatable SHN_UNDEF target or inactive SHT_NULL header remains an explicit
  unknown with the original reported section index and offset.
- REL/RELA symbol references retain their original table and entry indices.
  Positive indices resolve through a validated symbol table; symbol index zero
  means a zero symbol value without a table lookup, including when no table is
  linked. Malformed references fail with the affected section and symbol index.
- Section-name and symbol tables require declared SHT_STRTAB links.
  SHN_UNDEF explicitly means no section names: display is empty, raw name and
  location unknown, with the original name offsets retained. Extended section-name
  indices resolve through section zero and undergo the same validation.
- Symbol tables require a declared SHT_STRTAB link. Name offsets and terminators
  must stay inside the declared string table; malformed references fail before
  unrelated bytes can become names. Dynamic dependencies use DT_STRTAB/DT_STRSZ
  with a unique file-backed mapping; ambiguous or unbacked mappings are
  explicitly unsupported.
- Name display strings use UTF-8 replacement for opaque bytes, including
  sectionless dependency names and interpreter paths. Raw name
  bytes and string-table ranges retain observed identity where resolvable;
  ranges include the terminating NUL and base64 bytes exclude it.
- NOBITS and NULL sections provide no file bytes. Reported file-backed ranges
  are checked against snapshot size again at the public boundary. PT_NULL payload
  fields are unused: reported numbers remain, file backing is none and interpreted
  permissions are null. Segments with zero file size also have no file bytes.
- Sectionless dynamic images still report dependency names with raw bytes and
  file locations where uniquely mapped. Missing symbol/relocation section tables
  do not establish that those runtime tables are absent.
  Upstream RELRO/canary heuristics rely on sections and can be incomplete in
  this case; their reported candidates retain an explicit coverage limitation.
- DT_NEEDED/PT_INTERP are reported names, not resolved runtime paths. GOT/PLT
  maps are derived convenience views and may collapse aliases. PLT inference
  can emulate selected instructions in Unicorn; its outputs are static candidates.
  Each PLT section (`.plt`, `.plt.got`, `.plt.sec`, `.MIPS.stubs`) uses its
  own Unicorn instance with a 1 GiB virtual map. REA releases each instance
  before the next section. The tested CET x86-64 images used about 1.1 GiB of
  address space during PLT emulation and fit within the default limit. Under
  a tighter `address_space_bytes`, upstream skips the remaining PLT sections
  and reports a warning in `diagnostics.stderr`. Structural facts are unaffected.
  Exec syscall tracing observes host process launches. Map completeness
  remains unknown and original upstream warnings are returned inline.
- Canary, PIE, NX, executable-stack and RELRO are static inferences. NX and
  executable-stack are separate upstream indicators: on x86-64 an executable
  stack can accompany an unknown (`null`) NX indicator. ET_DYN can be a shared
  library, and an absent canary symbol does not prove every function unprotected.

When complete layout Evidence is already retained, `inspect_analysis_view` /
`inspect-analysis-view` projects a summary, the mitigations or linkage facet,
one section or symbol, or a stable page without re-running the decoder. CLI
one-shot invocations pass portable inline Evidence JSON; an MCP session uses
the retained `evidence_id`. Page `limit` is required and bounded by the
measured MCP stdio budget documented on the tool contract.
An empty retained section or symbol collection has no valid item index. Its page
view can still return an empty page.
Malformed authenticated layout input remains rejected with the owning schema's
safe field diagnostics under `source.normalized_result`, including the field
path and type or value reason. Evidence authentication and decoder validation
remain separate boundaries.

Over MCP, `inspect_binary_layout` with `"detail": "summary"` retains the
complete layout Evidence in the session and returns only its summary view.
Its `normalized_result.parent_evidence_id` names the retained layout for later
section, symbol, mitigation or linkage views. With `detail` omitted,
`inspect_binary_layout` returns complete Evidence inline when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget),
and a retained summary for larger layouts when the summary fits and can be
retained. Otherwise, use `details.reported_limits.agent_budget.next` from
the MCP `resource_constraint` error to page the retained layout. Budgeted
delivery requires a retaining session with `inspect_analysis_view`.
The one-shot CLI command returns complete Evidence inline.

Complete results have a 32 MiB input, 64 MiB reply, 1 MiB combined diagnostics
and 30-second owned command deadline. `REA_PWNTOOLS_MAX_INPUT_BYTES` is the
runtime setting `pwntools.max_input_bytes`. Change the active value with
`update_analysis_settings`. It raises the input default alone, up to 1 GiB.
Per-call `producer_limits` selects
`input_bytes`, `output_bytes`, `diagnostic_bytes`, `address_space_bytes`,
`file_bytes`, and `cpu_seconds`; positive safe integers apply on the next call.
`input_bytes` overrides the accepted setting. File admission
follows selected `output_bytes` unless `file_bytes` is explicit. The separate
`pwntools_timeout_ms` controls each command wall deadline. On CLI pass
`--producer-limits '{"cpu_seconds":60,"output_bytes":134217728}'`. The
reply budget applies to the decoder record; the CLI/MCP Evidence envelope adds
copies and encoding overhead. The
pinned MCP SDK defaults to a 10 MiB receive buffer. Large complete results need
a caller-configured `StdioClientTransport({ maxBufferSize: ... })` and a matching
server `REA_MCP_MAX_RESPONSE_BYTES`. See [MCP delivery budgets](../../reference/mcp-contracts.md#tool-results).
These settings affect delivery, not decoder coverage or limits. The large
extended-index verification uses 256 MiB and an explicit five-minute request
timeout in its separate opt-in MCP lane. REA does not silently truncate the result. Python lowers resource soft limits to the selected policy: defaults are 3 GiB
virtual address space, 30 CPU seconds and 64 MiB file output. Inherited tighter soft/hard limits are
retained, and the effective values are returned in the result limitations. Virtual address space is not RSS;
Unicorn needs a large virtual map. Limits fail with no partial success, except
upstream PLT emulation, which returns a reduced PLT map with its warning in
`diagnostics.stderr` when the address space cannot fit an emulator, and
owned process/root cleanup completes independently of cancellation.

For core files and optional pwndbg mapping context, use the
[recorded-crash workflow](recorded-crashes.md). The binary-layout operations
described here do not provide debugger session state or control, or establish
support for other operating systems/architectures.

Typed decoder failures retain bounded `captured_output` (stdout, stderr and an
explicit truncation flag) alongside the original failure category and reason.
Successful `diagnostics` also exposes the supervisor's `truncated` flag. Output
beyond the complete diagnostic budget is rejected, including when the decoder
writes a valid reply; cleanup and late cancellation reuse the observed flag.
Memory allocation failures use `resource_constraint`, with effective resource
limits (or an explicit unknown) and memory-specific recovery guidance. A
MemoryError alone does not establish the exact failed allocation or that a
particular budget was exhausted. Invalid undersized symbol entries are rejected
before REA reports source ranges for them.
The bridge reserves 1 MiB to report allocation failures. If even error reporting
or serialization fails with MemoryError, its reserved exit status preserves the
resource classification with unknown effective limits.
Reserved exits require a matching private marker written by the bridge's actual
failure branch. Bare launcher exits or missing/unwritable markers retain process
diagnostics with the resource cause unverified.
Signal termination alone is never classified as observed memory exhaustion.
The small bootstrap also covers catchable MemoryError during adapter imports,
compilation and initialization. Python interpreter startup failures before the
bootstrap runs retain their observed process diagnostics without guessed causes.
SIGXCPU retains a CPU resource diagnostic and CPU-specific recovery advice.
Observed EFBIG writes or SIGXFSZ termination retain a file-size resource
diagnostic and file-size-specific recovery advice. If a tight file limit also
prevents writing the limit record, effective values remain unknown.
The bridge records actual limits in owned storage before analysis; missing or
malformed limit reports remain unknown with their read failure preserved. A
received signal alone does not establish its exact cause. Dynamic tags require
a complete DT_NULL inside PT_DYNAMIC; interpreter names and ranges end at the
first NUL, with any padding still represented by the original segment range.

## Ghidra process failures

When output from the failing Ghidra startup or operation reports
`java.lang.OutOfMemoryError`, REA returns `resource_constraint`. Java heap or GC
overhead exhaustion includes heap-specific recovery advice. Metaspace and array
size failures do not recommend increasing the heap; native-thread exhaustion is
reported as a capacity constraint with unknown limits.

`configured_jvm_max_heap` records the explicit `-Xmx` value selected by REA's
launch builder, and `configured_jvm_max_heap_source` names the setting that
selected it: `GHIDRA_HEADLESS_MAXMEM`, `GHIDRA_MAXMEM`, or `default` for REA's
`2G`. It is a configuration fact, not measured memory use or proof of
the effective JVM limit; JVM environment options may affect that limit.
When a Windows script wrapper selects the JVM, both values remain unknown.
A startup-deadline `provider_timeout` states this heap, or that it is unknown,
in its remediation without treating it as the cause.
Historical stdout and stderr remain available, but classification uses only the
failing operation's `failure_output`. Retained stdout and stderr share an 8 MiB
budget, but every drained byte is scanned for `java.lang.OutOfMemoryError`:
`failure_output.observed_oome` records the latest confirmed token's bounded line per stream from
the failing operation, with its byte offset, even after the budget is spent. These observations own OOME detection; retained text that ends at a class-name prefix cannot confirm a complete token. `line_complete` distinguishes a known line end from an incomplete trailing context; `invalid_utf8` marks replacement-decoded context.
Incomplete operation output without an observed OOME keeps the original failure code and explains that a memory cause cannot be ruled out. Incompleteness alone does not confirm a memory constraint or justify heap-specific advice. Token context stays within the failing operation's checkpoint; a class-name prefix in a different identifier is not OOME evidence. A trailing bare token requires an observed stream EOF to establish its boundary.
Output draining waits at most one second,
subject to earlier cancellation or the startup deadline. `output_incomplete`
marks a snapshot taken before stream closure; cleanup ownership remains with
the session until release succeeds.

A kernel or container OOM killer ends Ghidra with `SIGKILL` and prints no
`OutOfMemoryError`. When a process or protocol failure records
`exit_signal: "SIGKILL"` and no `stop_requested`, REA reports the signal
instead of generic `rea doctor` advice. The process supervisor records
`stop_requested: true` once REA begins stopping Ghidra, before it sends any
signal, so REA's own SIGKILL is never reported as an outside kill.

On Linux with cgroup v2, REA also reads its own cgroup's `memory.events` before
launch and again after the kill, locating the group through the cgroup2 mount
in `/proc/self/mountinfo`. `memory_cgroup` records the group path,
`oom_kill_before`, `oom_kill_after` and `memory_max`. If the count rose, REA
returns `resource_constraint` with `resource: "memory"` and `cgroup_memory_max`
in `reported_limits`. The count covers every process in REA's cgroup and its
child groups, which can include processes outside REA's process tree when the
group is shared, so a rise shows that the kernel OOM killer ended a process in
that cgroup or a child group, not which process it chose. `memory_max` is the
limit in bytes, `"max"` when the group sets none, or `null` when it could not be
read; a limit on a parent group is not read. The limit also covers Ghidra's
native decompiler processes, whose number follows the available CPUs, so the
advice does not recommend a larger Java heap. When the session had already
completed an operation, the advice keeps the instruction to reopen the target
with `open_binary`. Without a cgroup v2 memory group, or when the count did not
rise, the failure stays `execution_failure` and names the signal as a possible
out-of-memory kill.

## PE header admission

`inspect-pe-imports`, `inspect-native-exports` (PE), `inspect-pe-load-config`,
`inspect-pe-resources`, `inspect-pe-certificates` and
`inspect-binary-hardening` (PE) share one header reader. It reads the image as
the Windows loader does instead of refusing the declarations the loader
ignores or caps. Every reader except hardening reports them in
`header_anomalies`:

| `code`                                  | Declaration                                                                                          | Read as                                                                                                             |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `optional_header_size_below_fields`     | `SizeOfOptionalHeader` ends before the fixed fields or data directories                              | Fields at their fixed offsets; the value only locates the section table                                             |
| `directory_count_above_maximum`         | `NumberOfRvaAndSizes` above 16                                                                       | The first 16 directories                                                                                            |
| `size_of_headers_inconsistent`          | `SizeOfHeaders` before the section table end or past the file                                        | Headers at their declared offsets; only file-backed header bytes are mapped                                         |
| `directory_size_below_structure`        | A directory `Size` below the structure read at its RVA (export, import, delay import, TLS, resource) | The structure at its RVA; import descriptors to the null terminator; the resource tree within its file-backed bytes |
| `directory_size_past_file_backed_bytes` | A resource directory `Size` past its file-backed bytes                                               | The tree within those bytes                                                                                         |

DOS page and load-module fields do not affect PE admission, and a `PE\0\0`
signature at `e_lfanew` declares the image. One exception: a valid DOS
relocation table (starting at or after byte 28, with valid page fields) that
covers `e_lfanew` owns those bytes as DOS data, even when they point at a PE
signature. A table that describes no DOS load module does not. A pointer whose
bytes name no Windows header is `unsupported_target` while the DOS module is
valid and a malformed target otherwise. A data directory with a
zero RVA is absent. Section raw bytes that overlap the headers or other
sections are layout facts, and every reader maps RVAs through the same
file-backed section content. A read is refused only when the operation needs
the bytes and they are unmapped, ambiguously mapped or past the file end, as a
malformed target. Windows headers that overlap the 64-byte DOS header
(`e_lfanew` below 64), section tables or required section bytes past the file
end, and section ranges that overflow the address width remain refused by
every reader. Static inspection does not establish that Windows would load the
image.

Every static PE result reports the optional-header `image_base` once, as a hex
VA. Location fields name their space: `rva` is relative to the image base,
`va` (or a `_va` suffix) is the image base plus that RVA and is what provider
tools such as `xrefs` accept, and `file_offset` or a `location` range is bytes
in the file. Import rows carry `iat_va` beside `iat_rva`. Export rows keep
`address` as the VA name they have always used.

## Portable PE resources

`inspect_pe_resources` / `inspect-pe-resources` inspects an explicit PE32 or
PE32+ file without an active target, native engine, Python, or Windows SDK:

```sh
rea inspect-pe-resources ./selected.exe --json
```

```json
{
  "name": "inspect_pe_resources",
  "arguments": { "path": "/artifacts/selected.exe" }
}
```

With `detail` omitted, complete Evidence is returned when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget).
A larger resource tree, such as a stock `explorer.exe`, returns the retained
summary instead: artifact identity, format, machine, the resource directory,
coverage, directory, resource and icon-group counts, and resource counts by
type and by language in first-seen order. Each count list keeps at most 8,192
serialized bytes of rows and counts the rest in `omitted`.
`detail: "complete"` always returns everything. The CLI accepts
`--detail summary --evidence_output /absolute/path/resources.json` to save the
complete Evidence and print the summary. `inspect_analysis_view` kind
`evidence-json` pages the complete record without reopening the image.

The complete Evidence identifies the stable artifact snapshot by path, byte
count and SHA-256. Resources retain separate type, name and language identities:
numeric IDs are distinct from UTF-16 names, whose original bytes are also
reported. Directory headers, entries, data entries and payloads retain original
file offsets and lengths. Each opaque payload has its own SHA-256; code page and
reserved data-entry fields are preserved. The complete inventory requires
numeric IDs to appear in ascending order within each directory. REA inventories
named siblings in their stored order and identifies names by their exact UTF-16
bytes. Named-entry ordering varies across producers.

Every `directories[]` row retains its identity `path` and the matching incoming
`entry_locations`: both are empty for the root, then contain the type and
optionally the name. Empty branches keep these identities even when they have
no payload leaves. Shared directory bytes produce a row for each incoming path,
with the original directory range and each path's own entry locations. These
rows are included in the metadata budget. A present empty root remains distinct
from an absent resource data directory (`directory: null`, `directories: []`).

Some files hold two leaves with the same type, name and language, such as the
two version resources in Microsoft's `System.ValueTuple.dll`. REA lists each leaf
in stored order with its own `index` and does not choose the one Windows would
load.

RT_GROUP_ICON records expose original image descriptors and RT_ICON candidates.
A reference resolves only when exactly one icon with the same numeric ID and
language exists. Missing references, repeated or other-language candidates and
declared-size mismatch remain explicit. Encoded dimensions are preserved (zero denotes 256 pixels).
This is static reference inspection; no image decoding, language fallback,
resource loading or selected-file execution occurs.

An absent resource data directory is a complete empty inventory. Headers follow
[PE header admission](#pe-header-admission). Truncated tables, cycles, duplicate sibling types or names, unbacked or
ambiguous RVA mappings, nonidentical overlapping ranges and unsupported tree
shapes fail explicitly, rather than returning partial inventories. Exact shared
payload ranges are supported. The supported tree has three levels: type, name,
and language. Other resource payload formats remain opaque.

`max_file_bytes`, the [read allowance](../../reference/limits-and-recovery.md#static-reader-read-allowance) for headers, directories and resource
ranges, defaults to 64 MiB (maximum 512 MiB); `max_entries` defaults to
16384, the largest stock Windows resource image measured with headroom
(maximum 65536); `max_metadata_bytes` bounds the complete result and defaults
to 8 MiB (maximum 256 MiB). CLI options are `--max-file-bytes`,
`--max-entries` and `--max-metadata-bytes`. Exceeding any budget fails without
truncation.
Parser refusals report the exhausted limit and enforced maximum in
`details.reported_limits`. For `max_entries`, `lower_bound` counts entries
already examined plus the current directory when later directories may add
more. At the final language directory, the complete count is known and
`details.limit.required_value` gives the retry value if it fits. A count
above 65,536 reports `fixed_ceiling` and omits `details.limit`.
Large Evidence envelopes may require a caller-configured MCP transport receive
buffer because envelope copies add overhead. Requests honor cancellation during
snapshot reading, directory traversal and payload hashing. The operation reads
regular files only and rejects symbolic links.

## Byte entropy triage

Entropy admission preserves the caller's spelling in `caller_input_path`. On
Windows, the selected regular file's case-only filesystem spelling is used
consistently in committed paths through both CLI and MCP. Symlink, junction and
short-name aliases are not replaced with a different path. General path
normalization remains lexical and does not probe source-discovered paths.

`inspect_byte_entropy` / `inspect-byte-entropy` profiles any local regular file
without an analysis engine, execution, extraction or network access.

```sh
rea inspect-byte-entropy ./firmware.bin --block-size 4096 --json
rea inspect-byte-entropy ./firmware.bin --offset 4096 --length 65536 --json
```

```json
{
  "name": "inspect_byte_entropy",
  "arguments": { "path": "/artifacts/firmware.bin", "detail": "summary" }
}
```

Complete Evidence includes `artifact` (original path, byte size and SHA-256),
`block_size`, `window`, `file_entropy`, `thresholds`, `blocks`, `runs` and
`limitations`. For a 4096-byte zero-filled file, the entropy fields are:

```json
{
  "block_size": 4096,
  "window": { "offset": 0, "length": 4096 },
  "file_entropy": 0,
  "thresholds": { "high": 7.2, "low": 1 },
  "blocks": [{ "offset": 0, "length": 4096, "entropy": 0 }],
  "runs": [{ "offset": 0, "length": 4096, "classification": "low" }]
}
```

Offsets and lengths are decimal byte counts. Blocks begin at the requested
`offset` (default zero); omitted `length` extends to EOF. Explicit windows past
EOF fail rather than silently clipping. The final block may be shorter.
`block_size` must be a power of two from 256 through 65536, default 4096. A
window may produce at most 32,768 block rows; larger requests fail before the
file scan with a capacity error. Its `details.limit` names `block_size` (range
256 to 65536, default 4096) while a larger block admits the window, else
`length`, whose maximum is 32,768 blocks of the selected `block_size`; page a
larger window with `offset` and `length`.
SHA-256 and `file_entropy` always cover the entire file, including when a window
is selected. Empty files and empty windows are accepted; empty entropy is zero
by convention. The tool reads the size the file reports. A file that reports size
0, such as a Linux `/proc` entry, returns no blocks with a limitation that the
result does not show the file is empty. File identity, size and timestamps are checked across the read;
detected changes produce an error rather than Evidence.

Shannon entropy is reported in bits per byte from 0 to 8, rounded to four decimal
places. Adjacent blocks with reported entropy at least 7.2 form `high` runs;
blocks at most 1.0 form `low` runs. Other blocks interrupt runs. Entropy does not
prove encryption, and this measure cannot distinguish encrypted from compressed
data. Small blocks can underestimate entropy; the result is a triage clue.

With `detail` omitted, complete Evidence is returned when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget);
a larger result returns the summary instead. `detail: "summary"` always
returns the summary (the CLI also needs `--evidence_output PATH` to keep the
complete record), and `detail: "complete"` always returns every block inline.
The summary reports file entropy, thresholds, the selected window, block and run counts,
the first 64 runs in offset order with exact file offsets, and the ten longest
runs (ties ordered by file offset).

`inspect_analysis_view` pages the retained series by index, without rereading
the file:

```json
{
  "source": { "kind": "retained-evidence", "evidence_id": "ev_…" },
  "view": {
    "kind": "byte-entropy",
    "collection": "blocks",
    "offset": 2048,
    "limit": 256
  }
}
```

`collection` is `blocks` or `runs`; `limit` defaults to 256. Continue with
`coverage.next_offset`. On the CLI, add `--evidence_output PATH` to keep
the complete record and page it with an `evidence-file` source.

To find the block containing a byte at file offset `x` inside the selected
window, use `floor((x - window.offset) / block_size)` as the zero-based
`blocks` view offset. For example, a 513-byte window starting at byte 3
with 256-byte blocks covers bytes 3 through 515. Byte 260 falls
in block 1. A page with `offset: 1` and `limit: 1` returns a row starting at file
offset 259 and `coverage.next_offset: 2`. Use that offset to fetch the final
one-byte block at byte 515. Runs align with block boundaries.

Reads use one block-sized buffer and a 256-entry histogram. Complete Evidence
can become very large because it includes one row per selected block, and
summary delivery still retains that full list. Use a shorter length or a
larger block size to reduce it. Full Evidence and its serialization require
memory proportional to the number of selected blocks. The 32,768-row ceiling bounds the actual retained block objects and
their serialized representation: a cap-sized run below produced 1,514,877
serialized bytes and increased V8 heap use by 21.2 MiB on the measured host.
The cap therefore bounds this output independently of file size; it is not a
portable process-memory guarantee. Narrow the window or increase block size to
reduce retained rows further.

Local service measurement (macOS arm64, Node 24.18.0, 100,000,000-byte file,
4096-byte blocks, file already in the OS cache): first process run took 1.113 s
wall / 1.148 s CPU with 145.3 MiB peak RSS; a second run in the same process took
1.015 s / 1.035 s CPU, with cumulative peak RSS 155.8 MiB. Each read 100,000,000
bytes and produced 24,415 blocks. Measurements include Evidence construction,
summary projection and JSON serialization, with no child processes. Complete
Evidence serialized to 1,122,303 bytes and its summary to 2,705 bytes. A
cap-sized 134,217,728-byte sparse file with 4096-byte blocks produced 32,768
rows and 1,514,877 serialized bytes; V8 heap use increased by 21.2 MiB and RSS
by 18.1 MiB in that process. This separate measurement used the same macOS
arm64 host and Node version. Cold disk I/O, token counts and an agent
investigation were not measured; there was no previous equivalent tool to
benchmark. These figures do not establish a portable peak-memory bound,
constant memory for retained Evidence or faster agent task completion.

## Printable strings

`inspect_file_strings` / `inspect-file-strings` lists printable strings in any
local regular file, including one no format route recognizes, without a
provider session, an analysis engine, execution or network access.

```sh
rea inspect-file-strings ./unknown.dat --json
rea inspect-file-strings ./unknown.dat --encodings utf-16be --min-length 8 --json
rea inspect-file-strings ./firmware.bin --offset 4096 --length 65536 --json
```

```json
{
  "name": "inspect_file_strings",
  "arguments": { "path": "/artifacts/unknown.dat", "detail": "summary" }
}
```

Complete Evidence includes `artifact` (original path, byte size and SHA-256),
`window`, `min_length`, `encodings`, per-encoding `encoding_counts`, `strings`
and `limitations`. Each string
reports its file `offset`, `byte_length`, `encoding`, `length` in characters
and `value`:

```json
{
  "offset": 4,
  "byte_length": 11,
  "encoding": "utf-8",
  "length": 11,
  "value": "Version 2.1"
}
```

`encodings` selects `utf-8`, `utf-16le` and `utf-16be`, default `utf-8` and
`utf-16le`. UTF-8 strings are well-formed UTF-8, so ASCII is included; an
ill-formed or truncated sequence ends a string rather than being replaced.
UTF-16 strings are read at both byte alignments and admit only printable
Latin-1 code units. Printable means tab, U+0020 to U+007E, or U+00A0 and above
other than noncharacters U+FFFE and U+FFFF. `min_length` counts characters,
from 1 through 4096, default 4. Results are in file-offset order. The same bytes
can appear under more than one encoding, for example when UTF-16LE text also
reads as UTF-16BE one byte later.

`offset` and `length` select a byte window as for byte entropy; explicit windows
past EOF fail. A string that touches a window edge which is not a file edge
carries `window_edge` (`start`, `end` or `both`) because it may continue
outside the window. This includes a window edge that splits a UTF-8 character
or a UTF-16 code unit next to the string. A split UTF-16 unit counts only
when the visible byte permits a printable Latin-1 character. A visible high
byte must be zero. A visible low byte must be printable.

A `value` keeps at most 256 characters and then carries `value_truncated: true`.
Its `offset`, `byte_length` and `length` still cover the whole string. SHA-256
always covers the whole file. File identity, size and timestamps are checked
across the read.

A window may retain at most 32,768 strings. A larger one fails with a capacity
error whose `details.limit` names `length` and gives a known fitting window
from the same `offset`, not necessarily the longest. Continue from there with
the next `offset`. Dense data reaches the cap quickly: 100,000,000 random bytes fit only
1,990,180 bytes per window at the default settings, and a 206 MB Electron
framework fit 7,243,718 bytes.

With `detail` omitted, complete Evidence is returned when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget);
larger results can include a summary with the window, settings, `string_count`,
per-encoding `encoding_counts` and up to 64 strings in file-offset order.

The `file-strings` view uses a string index, unlike the byte offset of the
scan window. If you received the first 64 strings and want the remaining
ones, continue at index 64 without rereading the file:

```json
{
  "source": { "kind": "retained-evidence", "evidence_id": "ev_…" },
  "view": { "kind": "file-strings", "offset": 64, "limit": 256 }
}
```

If the summary was withheld, start at index **0** to avoid skipping the
first 64 strings. Use the retained source from `delivery.next.arguments.source`
on the CLI or `details.reported_limits.agent_budget.next.arguments.source`
in an MCP budget error. Replace the suggested JSON view with the
`file-strings` view above, adjusting `offset`. The default `limit` is 256.
Continue with `coverage.next_offset`. If the CLI saved no copy, repeat the
scan with `--evidence_output PATH` and use that bundle as an `evidence-file`
source.

A string is a byte pattern, not a parsed field: it does not show how the file
uses those bytes. Local measurement (macOS arm64, Node 24.22.1, file in the OS
cache): a 7,000,000-byte window of the 206,516,896-byte framework above, with
its whole-file SHA-256, took 1.28 s with `utf-8`, 1.43 s with the defaults and
1.48 s with all three encodings, at 309 to 415 MiB peak RSS for the CLI
process. The defaults found 31,926 strings; complete Evidence serialized to
2,587,295 bytes and the summary to 8,941 bytes.

## Raw inventory

`inspect_raw_inventory` / `inspect-raw-inventory` maps any local regular file,
including one no format route recognizes, without a provider session, an
analysis engine, execution, extraction or network access. Use it to find what a
blob holds before you choose the next tool.

```sh
rea inspect-raw-inventory ./blob.bin --json
rea inspect-raw-inventory ./blob.bin --offset 1048576 --length 65536 --json
```

```json
{
  "name": "inspect_raw_inventory",
  "arguments": { "path": "/artifacts/blob.bin" }
}
```

Complete Evidence includes `artifact` (original path, byte size and SHA-256),
`window`, `leading_bytes` (the first 16 bytes of the file), an `identity` verdict
(`recognised`, `refused` with a reason, or `unrecognised`), `examined`,
`probing`, `candidates`, `ranges`, `next_probes` and `limitations`.

- `candidates` are verified compressed streams and signature matches for PE, ELF,
  thin Mach-O, DXBC, SPIR-V, PNG, DDS, Ogg, gzip, zstd and LZ4 at any file
  offset. Only `extent: "decoded"` marks a verified stream; the others are not
  identifications, and have a `length` only when the header declares one that
  fits the file (`extent: "declared"`). A PE length covers its sections and,
  when listed, its certificate table.
- gzip and zstd candidates are decoded to check them. One that ends cleanly has
  its exact encoded `length`, `extent: "decoded"` and `decoded_length`; any other
  has no length and a `probe` reason such as `invalid` or `truncated`. Each covers
  one gzip member or one zstd frame. Decoded bytes are counted, never returned.
  zlib streams are searched outside every known extent and listed only when they
  end cleanly.
- `ranges` partition the examined range into `candidate`, `zero` (runs of at
  least `minimum_zero_run` zero bytes, default 16) and `unexplained` ranges,
  each unexplained range with the entropy of all its bytes.
- `next_probes` names the follow-up calls. No native tool opens an image at an
  offset, so copy an embedded PE, ELF or Mach-O range to its own file first.
  A suggested window always fits the limits of the tool it names at that tool's
  default settings.

`unrecognised` means only that the header checks matched nothing.
`inspect_artifact` also checks for UEFI firmware volumes, ESP flash partition
layouts, embedded Godot PCK and appended ZIP archives, large JVM classes and
formats selected by file name, so `next_probes` names it for the whole file.

A zlib header is two bytes and matches random data, so a truncated zlib stream,
or one that needs a preset dictionary, is not listed. LZ4 is matched by signature
only, and raw deflate has no signature. A gzip header longer than 1,048,576 bytes
is not decoded (`probe: "header_limit"`); this release has no override, and the
probe budgets do not raise it. A PE header more than `max_pe_header_distance`
bytes after its `MZ` (default 65,536, at most 16,777,216) is not searched, and
`limitations` states the distance used. `offset` and `length` select a byte window as for byte entropy; the
whole file is still read, and signatures crossing a window edge are not
reported. One call records at most 4,096 candidates, and stops early when more
than 65,536 `MZ` starts are waiting for a distant PE header, which only a raised
`max_pe_header_distance` can cause. When it stops, `examined.next_offset` gives
the `offset` for the next call. When a window holds
more than 4,096 zero runs, `minimum_zero_run` doubles until they fit and shorter
runs stay in the surrounding ranges; a smaller window reports them.

`max_probe_encoded_bytes` (default 256 MiB) and `max_probe_decoded_bytes`
(default 1 GiB) bound the bytes fed to stream decoders and the output they
produce, shared by the whole call. A stream that fails to decode is charged for
its last output step, up to 16 KiB. `0` in either turns probing off. Probing runs
in offset order. When a budget runs out the call still succeeds with
`probing.status: "partial"`: `probing.next_offset` is where to continue,
`probing.limit` names the parameter, and later gzip and zstd candidates have
`probe: "not_probed"`. Continue with `offset` set to `probing.next_offset`. If
that is the `offset` the call started from, one stream needs more than the whole
budget and the same call would stop there again: raise the named parameter, or
add 1 to `offset` to skip that stream. `probing` covers only the `examined`
range, so its status can be `complete` while `examined.next_offset` still has
candidates to list.

To raise the budget:

```sh
rea inspect-raw-inventory ./blob.bin --offset 252786587 --max-probe-encoded-bytes 1073741824 --json
```

With `detail` omitted, complete Evidence is returned when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget);
a larger result can return the summary instead, with `candidate_count`,
`range_count` and the first 32 candidates and ranges. `inspect_analysis_view`
pages either collection without rereading the file:

```json
{
  "source": { "kind": "retained-evidence", "evidence_id": "ev_…" },
  "view": {
    "kind": "raw-inventory",
    "collection": "ranges",
    "offset": 32,
    "limit": 256
  }
}
```

`collection` is `candidates` or `ranges`; `limit` defaults to 256. Continue with
`coverage.next_offset`. On the CLI, add `--evidence_output PATH` to keep the
complete record and page it with an `evidence-file` source.

Local measurement (Windows 11 x64, Node 24.24.0, files in the OS cache, default
budgets, 314,572,800-byte generated files, time inside the service, peak RSS of
the process):

| File                                     |   Time | Peak RSS | Probing                          |
| ---------------------------------------- | -----: | -------: | -------------------------------- |
| Pseudo-random data                       |  4.7 s |  222 MiB | complete, no zlib candidate      |
| The same, probing off                    |  2.2 s |  193 MiB | disabled                         |
| 300 zlib streams of 1 MiB                |  2.6 s |  186 MiB | encoded budget, 241 verified     |
| Broken streams that each expand to 20 MB |  4.3 s |  195 MiB | decoded budget                   |
| A zlib header at every second byte       | 10.5 s |  415 MiB | encoded budget after about 1 MiB |
| Long runs of empty DEFLATE blocks        | 13.8 s |  211 MiB | encoded budget                   |

A budget of 1 GiB on the file with a header at every second byte took 41.5 s at
428 MiB. Two gzip candidates in the random data were coincidental matches and
are marked as failed probes. Unexplained ranges are read again for the zlib
search and for their entropy. Cold disk reads and token counts were not measured.

## Raw bytes at an offset

`read_file_bytes` / `read-file-bytes` returns the exact bytes of one window of
any local regular file, including one no format route recognizes, without a
provider session, an analysis engine, execution or network access. Use it to
look at a header or a record after `inspect_file_strings` or
`details.leading_bytes` points to an offset.

```sh
rea read-file-bytes ./unknown.dat --offset 0 --length 64 --json
```

```json
{
  "name": "read_file_bytes",
  "arguments": { "path": "/artifacts/unknown.dat", "offset": 0, "length": 64 }
}
```

`length` is required, from 1 through 1,042,022 (derived from the minimum MCP
response size; read longer ranges as consecutive calls). `offset` is a file byte offset,
default 0. `expected_sha256` is optional: when the file's SHA-256 differs, the
call fails and names both digests instead of returning bytes.

Evidence includes `artifact` (original path, byte size and SHA-256), `window`
(`offset`, `length`), `hex` (lowercase, two characters per byte, no
separators), `ascii` (one character per byte, `.` outside U+0020 to U+007E),
`next_offset` and `limitations`. `next_offset` is the offset after the window,
or `null` when the window ends at the end of the file; pass it as `offset` to
continue.

```json
{
  "window": { "offset": 0, "length": 4 },
  "hex": "7f454c46",
  "ascii": ".ELF",
  "next_offset": 4
}
```

A window that starts or ends past the end of the file fails; the error states
the file size and the bytes remaining from `offset`, so retry with a `length`
that fits. SHA-256 always covers the whole file, and file identity, size and
timestamps are checked across the read. Offsets are raw file offsets, never
load addresses. `ascii` is a display aid, not decoded text.

## Portable native exports

`inspect_native_exports` / `inspect-native-exports` reads the export table of an
explicit PE or ELF image on any supported host, without an active target,
native engine, `objdump` or Windows SDK:

```sh
rea inspect-native-exports ./runtimes/linux-x64/native/libexample.so --json
```

```json
{
  "name": "inspect_native_exports",
  "arguments": { "path": "/artifacts/native/example.dll" }
}
```

The complete Evidence identifies the stable artifact snapshot by path, byte
count and SHA-256. With `detail` omitted, `inspect_native_exports` returns
complete Evidence inline when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget),
and delivery facts for larger inventories. A summary accompanies those facts
only when it fits. On the CLI, follow `delivery.next` to page a saved inventory.
If the CLI saved no copy, use `--evidence_output` with a new path on the next run.
In a retaining MCP session with `inspect_analysis_view`, a summary that exceeds
the budget or cannot be retained produces `resource_constraint`. Follow
`details.reported_limits.agent_budget.next` to read the retained exports.

For a small initial MCP reply, select
`detail: "summary"`; this retains the complete Evidence and
returns artifact identity, table coverage and row counts. Use its
`normalized_result.parent_evidence_id` with `inspect_analysis_view`:

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "ev_<parent digest>"
  },
  "view": {
    "kind": "native-exports",
    "collection": "exports",
    "names": ["selected_name"],
    "fields": ["name"],
    "offset": 0,
    "limit": 32
  }
}
```

Names match exactly and preserve every same-name version or alias.
`name_prefixes` selects names that start with any listed prefix, for example
`["EVP_"]`; with `names`, both must match. Matching is case-sensitive and uses
the same identities as exact names: an ELF name that is not valid UTF-8 never
matches. `coverage.total` counts every matching row, so `limit: 1` returns a
count. Optional `indices` selects original row positions, intersecting a name
filter when both are supplied; empty filters select nothing. `source_index` always remains and,
with the parent ID, identifies the original export or issue row. Fields default
to the complete row; an empty field list returns only its identity. ELF `name`
selection also returns raw-byte and encoding qualifications. Fields from the
other format are rejected. `collection: "issues"` pages the complete diagnostic
records, with optional original indices. Offset and limit default to 0 and 64
and apply to matching rows in original order.

View `coverage` describes the selected page; `summary.coverage` or
`exports.coverage` preserves source-table coverage. An exhausted or empty page
does not make a partial source complete. Retained views never reopen the file.
The CLI uses the same projector and requires a durable bundle for an explicit summary:

```sh
rea inspect-native-exports ./libexample.so --detail summary --evidence_output ./exports.bundle.json --json
# Pass the summary's parent ID and the same view as JSON to inspect-analysis-view,
# together with --evidence-bundle ./exports.bundle.json.
```

- PE rows reproduce the export directory: each used export-address-table slot
  with its biased `ordinal` (`OrdinalBase` plus the slot index), one row per
  name (aliases share an ordinal), `rva` as the slot stores it, `address`
  as the preferred-base virtual address (image base plus `rva`), or
  `forwarder` text when the slot forwards to another DLL; a forwarder's `rva`
  locates that text. Unused zero-address slots are omitted;
  ordinal-only exports have a null `name`. The name-ordinal table stores an
  unbiased 16-bit EAT index; reported biased ordinals may exceed 16 bits. The
  directory's DLL name, ordinal base and timestamp are reported, and an image
  without an export directory is a complete empty inventory.
- ELF rows list defined `.dynsym` symbols with global, weak or GNU-unique
  binding and default or protected visibility. Each row keeps `value`
  (`st_value` as stored; bit 0 marks Thumb code on 32-bit ARM), `size`, `type`,
  `binding` and `visibility` (`"default"` or `"protected"`). ELF string tables do
  not declare a text encoding. Names that
  contain non-ASCII bytes are decoded as UTF-8 when those bytes form valid
  UTF-8; `name_utf8_decodable` records whether the non-ASCII name bytes are
  valid UTF-8 and `name_bytes_base64` retains those exact bytes (`null` for
  ASCII names). When they are not valid UTF-8, `name` uses a byte-preserving
  Latin-1 mapping and the raw bytes remain available. `version` is null for an
  unversioned symbol. A versioned
  symbol reports its GNU index, a name resolved from `.gnu.version_d` or
  `.gnu.version_r`, the corresponding `name_bytes_base64` and
  `name_utf8_decodable` facts (both null when the version name is unresolved),
  and the `hidden` flag from `.gnu.version`.
  Version names use the same UTF-8-when-valid, otherwise byte-preserving
  Latin-1 display mapping as symbol names; ELF does not declare either
  string's text encoding. `"unknown"`
  means the symbol-version table could not be read. A hidden version is not
  the default version that a by-name `dlsym` lookup selects.
  Definition names take precedence when both tables name the same index.
  A selected name that cannot be read remains unknown. An incomplete chain
  leaves earlier names unknown when its unread records could replace them.

Unreadable names, out-of-range name ordinals and unreadable forwarders are
listed in `issues`, their entries are not reported, and coverage is `partial`.
A PE export directory `Size` below its 40-byte table is read at its RVA and
reported in `header_anomalies`; `Size` still bounds forwarder strings. See
[PE header admission](#pe-header-admission).
PE export tables and strings use file-backed headers and declared section
content. A nonempty address, name pointer or name ordinal table with a zero
RVA makes the directory malformed. Empty tables can have zero RVAs.
A name's terminating NUL must also fit within those mapped bytes.
PE export names are bounded null-terminated byte strings and may continue
across adjacent file-backed section mappings when the virtual bytes are
unambiguous. Gaps, zero-fill and conflicting mappings remain unreadable names.
Unresolved symbol versions keep their rows: the version name is null when no
definition or requirement names the index, and `version` is
`"unknown"` when the version table cannot be read; coverage is likewise
`partial`. A dynamic symbol table without its null entry is malformed.
Entry 0 is the reserved undefined symbol: `st_info`, `st_other`, `st_shndx`,
`st_value` and `st_size` must be zero, and any other value rejects the table.
The gABI also requires `st_name` to be zero. A nonzero `st_name` with those
fields zero does not define an export: the entry is skipped, coverage stays
complete, and `limitations` records the name offset.

When `SHT_DYNSYM` is absent, including an ELF with no section headers, the
reader locates symbols and strings through `PT_DYNAMIC` and their file-backed
`PT_LOAD` mappings. `DT_HASH` or a nonempty `DT_GNU_HASH` supplies the symbol
count; if both supply a count, they must agree. A missing hash table or empty
GNU buckets without a SysV count leaves coverage `unsupported`, because the
complete symbol inventory is unknown. Unmapped, conflicting or truncated
table ranges are refused.

The dynamic fallback retains readable `DT_VERSYM` indices and hidden flags,
but does not decode names from `DT_VERDEF` or `DT_VERNEED`. Versioned exports
therefore retain their rows with null version names and `partial` coverage;
an unreadable `DT_VERSYM` retains `version: "unknown"`. Section-backed version
names continue to use the tables described above. A present section directory
with neither a dynamic symbol table nor a dynamic segment reports a complete
empty inventory. Mach-O exports are reported by `inspect_macho`.

ELF export tables marked `SHF_COMPRESSED` are not decompressed. A compressed
dynamic symbol table or its string table reports `unsupported` coverage rather
than treating stored bytes as symbols or names. Compressed version tables or
their string tables keep readable export rows with `partial` coverage and
unresolved versions. When version definition storage is compressed, requirement
names also remain unknown because unseen definitions may override them.

`max_file_bytes`, the [read allowance](../../reference/limits-and-recovery.md#static-reader-read-allowance), defaults to 256 MiB (maximum 512 MiB;
CLI `--max-file-bytes`); files up to 512 MiB are admitted whatever their size.
Export directories in PE headers are read like those in sections. An export or
dynamic symbol table above `max_entries` (default 262144, CLI `--max-entries`),
more rows than `max_entries`, or more retained names than `max_text_bytes`
(default 16 MiB) fails without partial success; the refusal's `details.limit`
names the control to raise. `max_structure_bytes` (default 16 MiB) bounds each
header, section and dynamic table read. Export rows do not establish that a symbol is reachable, safe to call
or loaded at runtime.

## Portable ELF dependencies

`inspect_elf_dependencies` / `inspect-elf-dependencies` reads the load-time
dynamic-dependency inventory of an explicit ELF32/ELF64 `ET_EXEC` or `ET_DYN`
image on any supported host, without executing it, invoking the dynamic
loader, or opening a disassembler:

```sh
rea inspect-elf-dependencies ./program --json
```

It reports needed libraries, search paths, symbol versions and versioned
imports. See [ELF dynamic dependencies](../../elf-dependencies.md).
