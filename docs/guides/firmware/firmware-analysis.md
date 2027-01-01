# Firmware analysis

REA accepts **Binwalk 3.1.x** for region inspection and **Unblob 26.6.x** for
explicit extraction. The report parsers are verified with Binwalk 3.1.0 and
Unblob 26.6.4. Another build on those lines is accepted, the observed version
is reported, and a limitation records that the parser was not verified against
that build. Binwalk and Unblob operations run only on Linux; other hosts
report the capability as unavailable. Verification covers Linux x64.
No device, root privilege, mount, emulation or execution of extracted programs
is needed. Arbitrary firmware bytes do not pass native executable admission;
select a returned ELF separately for supported Ghidra analysis. When a carved
firmware blob has no known header or load base, run
[`inspect_firmware_architecture_candidates`](firmware-architecture-candidates.md)
first to inspect embedded uImage/ELF declarations, Cortex-M vector-table load
bases, and instruction-signature margins before choosing `open_binary` inputs.
For bare-metal ARM M-profile and RISC-V images with a known load base, use
[`inspect_firmware_vector_table`](firmware-vector-tables.md) to decode system
exception vectors, external IRQ handler addresses, and optional CMSIS-SVD
interrupt bindings without opening a session, and use
[`inspect_firmware_mmio`](firmware-mmio.md) to find the peripheral addresses
that ARM, Xtensa, RISC-V, MIPS32, PowerPC, and ARM64 images access. Once a firmware or kernel target is open in a native provider, use
[`inspect_procedure_hardware_instructions`](hardware-instruction-channels.md) to
extract privileged system-register, CSR, special-register, barrier, and x86 port
I/O instructions from disassembled procedures.

`inspect_artifact` points to `extract_firmware` for a file that no reader
recognizes, and for a ZIP or TAR archive that holds a likely firmware image. A
vendor's download is often an archive around an image around a compressed file
system. Unblob opens those layers in one step from the original file.

On Linux, Binwalk and Unblob run as REA-owned processes and require a
procps-compatible system `ps`; see the shared
[Linux process prerequisite](../../getting-started/installation.md#linux-owned-process-prerequisite).

## Compare stored firmware components

For supported FIT and legacy uImage containers, use the built-in
`inspect-artifact` / `inspect_artifact` inventory and shared
`compare-artifacts` / `compare_artifacts` workflow. This route needs no Binwalk,
Unblob or extraction: exact logical paths, stored-byte hashes and declared
metadata establish component changes, with source Evidence and explicit unknowns.
The outer container at `.` is separate from its children. See the
[FIT version comparison recipe](../../fit-images.md#comparison) for CLI,
MCP, summary delivery and selected supporting facts. Its real-data verification
covers a pair of OpenWrt FIT releases; it does not establish comparison of
decoded root filesystems or arbitrary firmware formats.

## UEFI flash images and NVRAM variable stores

The bundled UEFI tools map PI firmware volumes, FFS files and sections in local
flash images. They also report plausible AMD PSP directory tables and scan for
AMI NVAR chains such as `StdDefaults`, plus TianoCore EDK2 / OVMF
`VARIABLE_STORE_HEADER` regions (`gEfiVariableGuid` /
`gEfiAuthenticatedVariableGuid`). An EDK2 store whose header is formatted but
not `HEALTHY` is still walked, with a limitation saying EDK2 treats it as
invalid. A store signature without the formatted marker is listed as rejected
rather than counted as absence. REA does not replay EDK2 fault-tolerant writes,
so when an FTW queue holds records, a store interrupted mid-reclaim may be
reported from its stale copy. The UEFI tools run independently of Binwalk and
Unblob. FFS file and section discovery applies to FFS2 and FFS3 volumes.
Volumes with other file-system GUIDs retain their header and extent, with the
body reported as unparsed. REA checks the volume header and block map against
the declared volume extent. FFS traversal accounts for volume extensions and
retains later files when the observed header or state establishes the next
file boundary. Otherwise the remaining bytes stay unparsed. Malformed FV extension
entries and conflicts between `UsedSize` and the claimed erased tail appear as
volume-scoped gaps. Readable FFS files remain selectable. A truncated file body
does not receive a verified checksum verdict. For a file without a body
checksum, a wrong fixed integrity marker is reported at its header byte.
A valid header can identify an occupied file range even when the file state
says its body is not yet valid. Those bodies produce a gap while later files
remain selectable.

```sh
rea inspect-uefi-firmware /path/to/flash.bin --json
rea inspect-uefi-nvram /path/to/flash.bin --json
rea extract-uefi-firmware /path/to/flash.bin /path/to/new-output \
  --volume-offset 4096 --source-stream flash --json
```

Use `inspect_uefi_firmware` and `inspect_uefi_nvram` from MCP with
`{"path":"/path/to/flash.bin"}`. A complete UEFI map of a 4 MiB OVMF image is
about 500 KB, so MCP `inspect_uefi_firmware` defaults to `detail: "summary"`.
It retains the complete map in the session and returns volume, file and
section counts with type tallies. Select rows with a `uefi-firmware` view, in
the same call or later through `inspect_analysis_view` with
`normalized_result.parent_evidence_id`:

```json
{
  "name": "inspect_uefi_firmware",
  "arguments": {
    "path": "/path/to/flash.bin",
    "view": {
      "kind": "uefi-firmware",
      "collection": "files",
      "ui_names": ["PlatformDxe"]
    }
  }
}
```

Collections are `volumes`, `files`, `sections`, `unknown-regions`,
`integrity`, `psp-tables` and `psp-candidates`, paged with `offset` and
`limit`. Files match exact `guids`, `ui_names`, `type_names` and
`volume_path`. Each file row lists up to 32 sections with type, offset,
length, SHA-256, `source_stream` and the `truncated` and `malformed` flags,
plus the file's `section_count`. `extract_uefi_firmware` targets those
offsets. The `sections` collection returns complete section records, matches
an exact `file_path` and `type_names`, and pages any longer section list. An empty page reports only the retained
rows; parser limits and coverage remain in the summary. Pass
`detail: "complete"` to receive every record inline. The CLI command always
returns complete Evidence.

To extract a mapped flash-backed volume:

```json
{
  "name": "extract_uefi_firmware",
  "arguments": {
    "path": "/path/to/flash.bin",
    "output_directory": "/path/to/new-output",
    "target": { "kind": "volume", "offset": 4096, "source_stream": null }
  }
}
```

Extraction also accepts `ffs-file`, `section`, and `whole-image` targets.
Volume, file, and section targets include mapped descendants. If inspection
raised `max_volumes`, `max_files`, or `max_depth`, use the same values for
extraction. The equivalent CLI options are `--max-volumes`, `--max-files`, and
`--max-depth`. Unparsed ranges
within the selection appear in `extraction_gaps` and make extraction partial.
The gap names the owning volume, file, or section and its source stream.
A payload that `max_output_files` or `max_output_bytes` kept from publication
is a `size-truncated` gap whose detail starts with that parameter and its
value, and the first limitation states how many payloads and bytes the output
budget withheld, the parameter that stopped them and its maximum. A
`depth-limited` gap names `max_depth`. A target offset that maps nothing is
refused with `inspect_uefi_firmware` as the way to find valid offsets.

Each published file records its owning FFS file in `ffs_file` (GUID, UI name,
type and logical path), or null for bytes outside any mapped file. A whole
OVMF image publishes 560 files, so MCP `extract_uefi_firmware` also defaults
to `detail: "summary"`. The summary returns file, byte, derivation and gap
counts, source, media-type and gap-kind tallies, and the first 8 published
files; a targeted extraction usually fits in that preview. Page the rest with
a `uefi-extraction` view through `inspect_analysis_view` and
`normalized_result.parent_evidence_id`. Calling `extract_uefi_firmware` again
needs another absent output directory and repeats the extraction. For
example, the three largest PE32 files:

```json
{
  "name": "inspect_analysis_view",
  "arguments": {
    "source": { "kind": "retained-evidence", "evidence_id": "ev_..." },
    "view": {
      "kind": "uefi-extraction",
      "collection": "files",
      "media_types": ["application/vnd.microsoft.portable-executable"],
      "order": "size-desc",
      "limit": 3
    }
  }
}
```

Collections are `files`, `derivations` and `gaps`. Files match exact
`media_types`, `sources`, `ffs_guids`, `ffs_ui_names` and `ffs_type_names`
and are ordered by publication (`source`) or by `size-desc`. Gaps match exact
`gap_kinds`. Pass `detail: "complete"` to list every file inline.
Bytes outside the file and volume headers that occupy an FFS alignment span
and differ from the volume's erase polarity are reported under the volume.
A gap in one volume leaves a fully extracted sibling's coverage complete.
Erased padding alone does not make a mapped volume partial. A whole-image
request that maps no volumes reports a gap with no published payloads.
A decoded record's
offset starts at zero in the stream named by `source_stream`. Pass that carrier
logical path when extracting by offset. For the original image, use MCP
`source_stream: null` or CLI `--source-stream flash` to disambiguate offsets.
Files carved directly from the image have an `original_file_range`. Decoded
files have a null original range and retain their byte range in the named
stream. Read `derivations` to trace each decoded stream back to its carrier.

LZMA-custom, LZMAF86, and AMD-zlib can yield nested volumes or section chains.
The LZMAF86 worker reverses the x86 branch filter before mapping decoded bytes.
A decoder limit makes inspection partial and appears as a size gap in
extraction. Only the declared or decoded output size meets that limit: as in
EDK II's one-call decoder, an LZMA stream's dictionary sizes only the decoder
window, which never exceeds the output, so a large dictionary on a small
section decodes. LZMA properties follow the LZMA1 specification (lc 0-8, lp
0-4, pb 0-4), and a corrupt stream is reported as malformed. When decoded bytes lack confirmed framing, extraction retains the
decoded stream and reports its unparsed range. Decode derivations cover the
input range examined by the decoder. Unread LZMA carrier bytes are reported
as a gap, including an optional end marker when a known-size stream completes
without examining it. When the common section header
bounds a malformed section, extraction reports that section's range and keeps
later valid sections selectable. Leaf payload ranges exclude type-specific
header fields. Nonzero bytes between aligned sections appear as a gap and
later sections remain selectable. An FV-image section must begin with one
confirmed volume. A missing volume or bytes beyond it produce a gap.
Incomplete UI names remain unknown, with their stored bytes available for
extraction. Readable guided section streams are mapped directly when the
section does not require processing. Reserved guided attributes produce a
gap and leave the carrier available. Guided integrity and authentication
remain unverified.
EFI standard compression and unsupported guided handlers make inspection
partial and produce extraction gaps. Set MCP `include_compressed` to false or pass
`--no-include-compressed` to omit undecoded carriers. PSP tables require a matching directory checksum. Failed checks stay in
the candidate list, and entry locations remain unverified declarations. NVAR results report names, data ranges and hashes,
raw 24-bit record-relative links (with `0xffffff` for terminal links), and
8-bit attributes. A named record holds either a GUID-table index or an inline
GUID. Data-only records have neither. Links remain observations and variable
contents are retained as byte ranges. A nested NVAR chain can begin with a
framed inactive record. The scan continues past framed inactive entries and
reports partial coverage for incomplete successors.

UEFI operations accept up to 128 MiB per image, with a shared limit of 100,000
structural records. Artifact inventory applies the same ceiling to volume
candidates, block maps, extension entries, and FFS headers. Inventory reports
unknown coverage when a volume exceeds the readable range, metadata conflicts
with the bytes, the file walk meets an unparsed suffix, a scan limit is reached,
or non-erased bytes lie outside every located firmware volume. Uniformly erased
(`0xff` or `0x00`) ranges outside the volumes keep complete coverage.

An `unknown-region-0x1000` limitation identifies the start of an omitted
range. For example, suppose a 4096-byte volume is followed by 4096 bytes
of `0xff` except for one byte at `0x1080`. The inventory reports the entire
4096-byte suffix starting at `0x1000`. The volume and its readable FFS
files remain listed. Inspect that range in the original image to locate
the non-erased bytes.

To investigate a possible second volume, run
`rea inspect-uefi-firmware ./flash.bin --json` and find the suffix in
`normalized_result.unknown_regions`. The `_FVH` signature starts 40 bytes
into a volume header. After a mapped 4096-byte volume, compare these
suffixes at offset 4096.

| Bytes after the volume           | `classification` |
| -------------------------------- | ---------------- |
| A single `_`                     | `no-fv-magic`    |
| 40 zero bytes followed by `_`    | `truncated`      |
| 40 zero bytes followed by `_FV`  | `truncated`      |
| 40 zero bytes followed by `_FVX` | `no-fv-magic`    |

In the first case the implied header would start inside the mapped
volume. In the middle cases the capture ends inside a possible signature.
Recover the missing bytes before counting another volume.

An aligned first volume can also declare 4096 bytes in a capture
that ends after 68 bytes. If the header is plausible, artifact inventory
can still identify `uefi` and report `coverage.status` as `unknown`. Check
`limitations` for the declared and observed lengths. Acquire the missing
bytes before concluding that the volume contains no files.

The nesting depth defaults to 3 for firmware and 2 for NVAR. Decoding is limited to 64 MiB per stream and 128 MiB across one operation.
An admitted operation has a 60-second deadline covering input, parsing,
decoding, and staging. Owned cleanup can continue past the deadline. Extraction
defaults to 10,000 files and 256 MiB of published file bytes in a fresh path
with an existing parent. Review `coverage`, `limitations`, and
`extraction_gaps` before relying on completeness.

The separate `open_binary` flash admission path requires a signature in the
first MiB and an aligned, structurally plausible firmware volume in the
bounded scan. Any file-system GUID qualifies, so an NVRAM variable-store
volume is admitted. Flash admission provides an artifact inventory. For
executable analysis, pass the returned path of an extracted PE32 payload to
`open_binary` and choose a provider that supports its format and architecture.
Runtime addresses remain unknown.

## Caller-supplied tools

Provide existing tools using absolute executable paths, scoped to your shell:

```sh
export REA_BINWALK_COMMAND=/absolute/path/to/binwalk
export REA_UNBLOB_COMMAND=/absolute/path/to/unblob
```

REA does not install these tools, their dependencies or system packages. It
checks the tool's `--version` banner when executing a request. Binwalk must
print `binwalk <version>` and Unblob must print the version alone. Inspection and
extraction have independent prerequisites; one does not require the other.
Capability discovery recommends `REA_BINWALK_COMMAND` for missing inspection
and `REA_UNBLOB_COMMAND` for missing extraction. Configuring the other engine
does not enable the unavailable operation.
Both require util-linux `prlimit`, normally `/usr/bin/prlimit`; override its
absolute path with `REA_FIRMWARE_PRLIMIT_COMMAND` if needed. Each request admits
the limiter only when its `--version` reports `<name> from util-linux <version>`
and its `--help` lists `--as`, `--fsize`, `--cpu` and `--core`; otherwise the
request is refused as a capability gap before the engine runs. `rea doctor` does
not currently inspect firmware readiness. Engine selection/version checks run
when the firmware operation is requested; successful general doctor checks do
not establish firmware tool or external-extractor availability.

REA retains at most 8 MiB of combined stdout and stderr per command. Exceeding
that diagnostic budget stops analysis with an explicit truncated-output error;
child process limits do not bound parent-side pipe retention. Completed commands
drain their output streams before recording diagnostics. Failed worker cleanup
retains the worker and workspace for retry before another request or at shutdown.

Unblob needs the external extractor for the selected format on its inherited
`PATH`: for example, `debugfs` for ext2/ext3/ext4. Its default Landlock sandbox
and skip rules stay enabled. Sandbox startup failures remain actionable errors;
REA does not retry with `--no-sandbox`. Missing extractors reported in a valid
analysis report retain partial results and dependency names inline.

Upstream sources are preserved unmodified as optional pinned submodules:

```sh
git submodule update --init third_party/binwalk third_party/unblob
```

Normal REA builds and npm packages do not include or build these sources or
engine binaries. See [upstream provenance](https://github.com/morluto/rea/blob/main/third_party/README.md).

### Windows submodule checkout

On Windows, the Unblob checkout stops with `error: invalid path`. Several
upstream test fixture names under `tests/integration/` contain characters,
trailing dots, or trailing spaces that NTFS does not allow; REA does not use
those fixtures. Keep the clone, exclude that directory, and retry from the
repository root in PowerShell:

```powershell
git -C third_party/unblob config core.protectNTFS false
git -C third_party/unblob sparse-checkout set --no-cone '/*' '!/tests/integration/'
git submodule update third_party/unblob
```

Both settings are required. While `core.protectNTFS` is enabled, Git for
Windows also rejects index paths that the sparse pattern excludes; the pattern
keeps the invalid names out of the worktree. The setting applies only to the
Unblob submodule. In Git Bash, prefix the `sparse-checkout` command with
`MSYS_NO_PATHCONV=1`; otherwise `!/tests/integration/` is rewritten as a
Windows path.

The extraction destination must be absent with an existing writable parent.
REA checks that selection before starting an engine and still acquires it
exclusively during publication. Invalid sources and destinations identify the
caller argument; failures inside an acquired workspace keep their own cause.
Published file `relative_path` preserves producer spelling for lineage; `path`
uses the writer's actual normalized filename. An extracted filename that cannot
be represented losslessly as UTF-8 fails publication explicitly with its raw
name bytes in hexadecimal instead of silently omitting the entry.
Unpublished symlinks retain the extracted tree's target bytes in lowercase
`link_target_hex`; `link_target` is null when those bytes are not valid UTF-8.
Older retained Evidence may omit the hexadecimal field. Unblob may have rewritten
the target before REA observed it, so these bytes are not necessarily those stored
in the firmware image.

## CLI and MCP

```sh
rea inspect-firmware-regions /path/to/firmware.bin
rea extract-firmware /path/to/firmware.bin /path/to/new-output
rea extract-firmware /path/to/firmware.bin /path/to/selected-output \
  --offset 64 --length 4096 --max-depth 3
```

The corresponding MCP tools accept the same intent:

```json
{
  "name": "inspect_firmware_regions",
  "arguments": { "path": "/path/to/firmware.bin" }
}
```

```json
{
  "name": "extract_firmware",
  "arguments": {
    "path": "/path/to/firmware.bin",
    "output_directory": "/path/to/new-output",
    "range": { "offset": 64, "length": 4096 },
    "max_depth": 3
  }
}
```

Both return Evidence with the original path and SHA-256, raw producer reports,
actual executable path/digest, version and limitations. Binwalk signature UUIDs
and Unblob blob IDs are producer-local identities; compare content hashes and
source ranges across runs. A matching version does not attest an installed
build's source revision, so that field remains unknown.

### Interpret the results

- Region offsets refer to bytes in the original firmware. `reported_size`
  preserves Binwalk's output; `size_basis=provider_reported_validation_unknown`
  reflects that Binwalk can replace unknown lengths with the next signature or
  EOF before serialization. Neither a signature nor its confidence byte proves
  a valid partition, encryption or runtime behavior.
- Extraction returns regular file paths, independently verified SHA-256 values,
  producer hashes when available, chunks, diagnostics and task derivations.
  Unblob's task report is unordered; REA resolves relationships by paths and
  blob IDs. Logical references use `$input`, `$output`, or `$output/<relative-path>`
  so a real file named `$input` stays distinct from the original input.
  Chunk offsets belong to the task's input file. Only chunks in the
  selected input have a known `root_file_range`, adjusted by the selected offset.
- Decompressed children have unknown original byte ranges and runtime addresses.
  Task lineage does not establish a byte-for-byte mapping through decompression.
- `partial` marks unknown/encrypted chunks, selected input bytes outside all
  reported chunk intervals, reported extraction problems,
  unpublished links/special files or reached depth limits. `complete` means the
  selected input is covered by reported chunk intervals and the engine finished
  its configured extraction without those reported conditions;
  default skip rules and format coverage still apply. It does not establish
  complete firmware reconstruction.
- `extraction_gaps` makes those conditions recoverable: a row identifies an
  unextracted region or a failed task/stage. A chunk retains its identity and
  byte range, plus its original-file range when it belongs to the selected input.
  `unclassified-range` rows identify selected input intervals with no reported
  chunk; their provider identity and handler stay null. An empty chunk inventory
  therefore cannot establish complete extraction of a nonempty selected input.
  A multi-file stage retains its reported ID and handler with unknown byte ranges;
  a standalone task failure keeps unavailable stage identity null. Rows retain exact dependency names from
  the producer's missing-dependency reports; an accepted report with no names
  remains a failure with unknown dependencies; no executable identity or specific installation step is inferred. Each row's `continuation_id`
  references one instruction in `extraction_continuations`, so many regions
  share recovery prose without losing any region identity. Instructions use
  already configured capabilities where one exists. Every extraction rerun
  requires a fresh absent `output_directory`, preserving the prior evidence.
  Unblob's declared `ERROR` severity establishes an extraction failure,
  including standalone `UnknownError` task exceptions. Warnings and resolved
  extraction problems remain diagnostics with partial coverage; they do not
  establish failed extractor stages. Standalone errors do not acquire a nearby
  chunk's handler or byte range.
  Nested unknown chunks use `inspect_firmware_regions` on the actual published
  child rather than repeating the same extraction with unchanged handlers.
  Inspection requires separately configured Binwalk (`REA_BINWALK_COMMAND`);
  without it, the inspection step is unavailable and the region remains unexamined. A listed gap does not
  mean the target is corrupt or that a retained region is empty; REA installs
  nothing.
- The destination must be absent, absolute, with an existing parent. Publication
  uses exclusive, symlink-resistant writes and durable digest readback. Existing
  destinations are never overwritten. This is not an atomic directory rename:
  a new tree can be visible while files are written. Failed uncommitted output
  is rolled back. Symlinks and special files are recorded without publication;
  empty directories, ownership and executable permission bits are not reproduced.

Select a verified native child for the existing tools:

```json
{
  "name": "open_binary",
  "arguments": {
    "path": "/path/from/extraction/usr/bin/program",
    "provider_id": "ghidra"
  }
}
```

Then use `analyze_function`, `inspect_native_api` or the other native primitives.
Native architecture and executable validation still apply. Generic
[MIPS ELF](../../providers/ghidra-mips.md) and
[RISC-V ELF](../../providers/ghidra-riscv.md) analysis have their own admission
rules. For supported flash images with a known architecture and load base, see
[raw-binary analysis](../../providers/raw-binary.md). The Binwalk and Unblob
workflows inspect and extract files. PPC decompilation, loading raw flash,
bootloader and device-tree interpretation, vulnerability scanning, emulation,
and hardware runtime capture are outside their scope.

## Resource and lifecycle policy

- Nonempty regular firmware inputs: at most **128 MiB**, copied and hashed into
  a private workspace before analysis. Growth beyond that allowance during
  copying receives the same typed input refusal as an already oversized file.
  Supply a stable copy within the allowance. No in-place source modification.
- One queued heavy operation per provider instance; Binwalk one thread and
  Unblob one worker. No automatic parallel extraction engines.
- Analysis defaults to **120 seconds**, from tool resolution and input snapshot
  through inspection and its final private-workspace cleanup, or extraction
  through report consumption and inventory, excluding queue waiting and retained
  cleanup admission. Inspection has no publication phase. Select `analysis_timeout_ms` in either MCP operation or
  `--analysis-timeout-ms` in either CLI command for slower analysis. Current
  results retain the actual budget; an absent historical value means unknown.
  Extraction publication and its final
  cleanup start a separate **120-second** budget; select
  `publication_timeout_ms` in MCP or `--publication-timeout-ms` in CLI for a slow
  destination. Valid budgets are integers from 1 through 2,147,483,647 ms (the
  timer representation limit). Publication timeouts identify their phase and
  verified file progress; verified writes before atomic commit are not a claim
  that output remains published after rollback. Caller cancellation applies to
  both phases and final cleanup. Phase handoff, publication commit and final
  completion also check monotonic elapsed time, so delayed timer callbacks
  cannot revive an expired budget.
- Analysis timeout recovery names the selected budget and the analysis control,
  not the later publication control. Keep the client call timeout above analysis,
  publication and cleanup headroom; keep the input/range/question unchanged.
  Resolve any reported incomplete cleanup before retrying. Raising wall time
  does not raise the CPU, memory, report, diagnostic or input limits.
- Inherited **1 GiB per-process address-space** limit,
  120 CPU seconds and zero core-dump allowance through `prlimit`.
- A Binwalk JSON report can use up to **8 MiB**. An Unblob extraction report
  can use **8 MiB plus 2 KiB per entry allowed by `max_output_files`**. Both
  reports must be valid UTF-8 and stay at least one byte below the inherited
  file-size limit. If the report reaches both limits, raising just one still
  leaves the report too large. REA rejects malformed or oversized reports
  without repairing or truncating the data.
  Exit status 0 is not an empty result: a missing, empty, malformed or
  oversized report fails with `unreadable_output`, its `report_state`, the
  command, exit status and captured output. REA does not retry automatically.
  Diagnostic output is bounded with exact captured byte counts.
- Default staging budget: **256 MiB** and **10,000 entries**, configurable using
  `max_output_bytes` / `max_output_files` (CLI `--max-output-bytes` /
  `--max-output-files`). Exceeding either selected staging budget returns a
  nonretryable resource constraint whose `details.limit` names the field, its
  effective value, range and default. Depth defaults to
  3, allowed range 1–10.

Staging budgets are polled and rechecked after exit; short-lived overshoot is
possible. The per-file process limit is one byte above the larger of the selected
payload budget and the report/diagnostic file allowances, so a small payload
selection still permits the mandatory report, and a staged file the kernel stops
at the limit exceeds its budget instead of passing as complete. A tighter
inherited host limit still applies and can remove that byte, so a staged file
that reaches the installed limit is rejected as possibly truncated.
The inherited file-size limit bounds each file, not total storage;
address-space limits are per process, not an aggregate memory quota. Worker
count is not CPU affinity for every external extractor. These limits do not
claim cgroup/container containment. Cancellation cleans the owned process group
before removing its workspace; uncertain cleanup retains resources and blocks
further operations in that provider instance.

## Verification

Generate small public, source-derived fixtures into ignored `_reference/`:

```sh
npm run fixtures:firmware
npm run verify:firmware
```

Fixture generation requires existing Python 3 and a host C compiler (`cc`);
override with `REA_FIRMWARE_PYTHON` / `REA_FIRMWARE_CC`. The independent oracle
records gzip offset/length and extracted file hashes. Real verification checks
CLI/MCP, full-file and selected-range extraction, unknown chunks, depth limits,
content parity and unchanged source bytes. No binary fixture is committed.

The optional missing-extractor lane asserts dependency names and the owning
handler in `extraction_gaps`. Those assertions must be run against the pinned
Unblob release to establish real-provider coverage; synthetic producer fixtures
alone do not verify Unblob's report nesting or stage identities. The gap ownership
claims remain unverified against real Unblob until that lane runs.

Additional lanes are explicit, so the base lane stays small:

```sh
# Existing mke2fs and debugfs required; put debugfs on the scoped PATH.
REA_FIRMWARE_VERIFY_EXT4=1 npm run fixtures:firmware
REA_FIRMWARE_VERIFY_EXT4=1 npm run verify:firmware

# Existing Ghidra 12.x (>=12.2) and its declared JDK required.
REA_FIRMWARE_VERIFY_GHIDRA=1 npm run verify:firmware
```

`REA_FIRMWARE_MKE2FS_COMMAND` selects the optional ext4 fixture producer.
`REA_FIRMWARE_FIXTURE_ROOT` selects generated data storage.
`REA_FIRMWARE_TEST_ENTRYPOINT` can select an isolated installed npm package's
`scripts/rea.mjs` to verify the packaged CLI/MCP workflow. Real coverage here is
generated gzip/USTAR/ext4 with a Linux x64 ELF child; SquashFS, UBIFS, proprietary
firmware, other hosts and architectures remain unverified. UBI volume containers
have a native reader; see [Inspect UBI images](#inspect-ubi-images). SquashFS 4.0
images also have a native reader that needs no external tool; see
[Inspect SquashFS images](#inspect-squashfs-images).

## Inspect ESP images

Use `inspect-artifact` / `inspect_artifact` on an ESP32-family app or
bootloader image, such as an OTA download or app partition, for its chip,
classified segments, checksum and SHA-256 results, descriptor and Secure Boot
v2 signature blocks. `extract-artifact` / `extract_artifact` writes one file
per segment and signature block. For an ESP8266 image, name the chip with
`--target-format esp8266-image` or `open_binary` `format: "esp8266-image"`;
REA reads its header, segments and checksum, and never detects one, because
it shares the ESP32 magic. Reading is portable and needs no external tool.
See [ESP images](../../esp-image.md).

## Inspect ESP flash dumps

Use the same tools on a whole-flash dump, such as `esptool read-flash 0 ALL`
output. The inventory reports the bootloader, the partition table and how it
was found, each partition with its declared type, flags and digest, ESP image
facts for the bootloader and each app partition, and the OTA records with a
derived selection; the running partition stays unknown. Extraction writes
each partition, `nvs_keys` included, as an ordinary file. For a dump that
does not start at flash address 0, select `esp-flash-image` with
`flash_offset`. See [ESP flash images](../../esp-flash-image.md).

## Inspect extracted devicetrees

Use [`inspect_devicetree`](../../devicetree.md) / `rea inspect-devicetree` on an
extracted DTB for its node/property tree, reservations, hardware summary and
selected phandle relationships. Inspection supports FDT v16, v17 and later
versions backwards compatible with v17. It is portable and requires no external
tool or disassembler.

## Inspect Intel HEX and S-record images

Use `inspect-artifact` / `inspect_artifact` on an Intel HEX or Motorola S-record
file for its address regions, declared start address and record facts, then
`extract-artifact` / `extract_artifact` for one raw file per region. Decoding is
portable and requires no external tool. See
[Intel HEX and S-record images](../../hex-records.md).

## Inspect uClinux bFLT flat executables

`inspect-artifact` / `extract-artifact` recognize a uClinux flat executable by
its `bFLT` magic and report the 64-byte header without running it or applying
its relocations. Text, data and the relocation table are extractable; gzip and
gzdata bodies are inflated under `artifact_limits.expanded_bytes`. The header
does not name a CPU. See [uClinux bFLT flat executables](../../bflt-executables.md).

## Inspect U-Boot legacy uImages

`inspect-artifact` / `extract-artifact` recognize a legacy uImage by its
`0x27051956` magic and inventory it without running or decompressing it.
The root facts record the 64-byte header (architecture, OS, type, and
compression as raw values and names, load and entry addresses, image name,
and timestamp) with the header and data CRC32 verified; the stored payload
is extractable as `payload.bin`, and multi-file and script images additionally
expose each sub-image as `image-<n>.bin` from the stored size table. Declared
addresses are facts from the header, not proven entry points, and compressed
payloads stay as stored. Intel HEX/S-record and FIT images are separate
readers and are not covered here. See [U-Boot legacy uImage](../../uimage.md) for
component padding, preserved names, resource policies and verification scope.

## Inspect Android OTA update payloads

`inspect-artifact` / `extract-artifact` recognize a CrAU v2 `payload.bin` by
magic and inventory its DeltaArchiveManifest without applying the update or
verifying signatures. Full payloads can reconstruct REPLACE, ZERO and
REPLACE_ZSTD partition images; delta operations stay inventoried and refuse
extraction. See [Android OTA update payloads](android-ota-payload.md)
for header facts, operation types, limits and verification scope.

## Inventory Android dynamic partitions

Run `rea inspect-artifact super.img --json` or call `inspect_artifact` in
an MCP session opened on the image. REA reads AOSP logical partition metadata
versions 10.0–10.2 from raw super images and metadata-only templates such as
`super_empty.img`. For a sparse super image, first use the Android sparse
image reader's `extract-artifact` workflow and then inspect `image.raw`.

REA reads the 52-byte geometry structure at offset 4096 in a raw image
and tries the backup at 8192 if the primary fails. A metadata-only template
has one geometry structure at offset 0. If a raw capture ends just after
the four-byte primary geometry magic, inspection fails before it can list
partitions. The error describes both failed copies. Its `details` identify
the primary with `failure_kind: "truncated"`, `field: "geometry"`,
`offset: 4096`, `available_bytes: 4` and `required_bytes: 52`.
Obtain the complete image and retry. Padding the capture cannot recover
the missing geometry.

The root reports the selected geometry and metadata copies, their byte offsets,
and their verified SHA-256 checksums. Each raw slot prefers its primary
metadata and tries a backup if that copy cannot be decoded. Evidence retains
failed copy offsets and reasons. An unreadable slot or a backup selected
after an unsupported primary leaves inventory coverage unknown. Readable
slots remain available. A template contains one copy without an assigned
slot. The runtime slot remains unknown.

Each partition records its stored name, attributes, group, and ordered linear
or zero extents. Group and device flags preserve the retrofit slot-suffix
declarations alongside the stored names. Undecodable group or device names
are preserved as hex bytes. REA checks extent lengths against the logical
block size and counts linear extent bytes toward each group's capacity.

A name such as `system_b-cow` with `group_name` `cow` is a copy-on-write
partition that a Virtual A/B update added. It holds snapshot data for `system_b`,
not a complete `system_b` filesystem.

Linear extents report a device-relative physical offset and the availability
of their range in the selected image. A capture that ends inside or before a
mapped range retains the primary metadata and marks that range as truncated.
Partition and extent record offsets locate the declarations in the selected
metadata copy.

A raw image that is longer than the first block device its metadata declares
leaves inventory coverage unknown. A limitation names the extra byte count and
the offset where they start. REA does not examine those bytes, and the
partitions stay listed.

Nonzero bytes in the padding after the selected geometry structure, or in the
4,096-byte reserved area at the start of a raw image, also leave coverage
unknown. A limitation gives their count and first offset.

The per-call `artifact_limits.android_super_image` policy defaults to four
slots, 2 MiB of declared metadata reservation, and 8,192 table records
across inspected copies. The supported maxima are eight slots, 8 MiB, and
32,768 records. The metadata reservation includes the primary and backup
slots of a raw image. If the record budget stops a later slot, the operation
reports a retryable limit failure and partial Evidence with the verified slots
and unknown coverage for the remainder. MCP can retain and page this Evidence.
The limits bound metadata work. REA hashes the entire carrier before reader
admission and makes another full pass to validate its identity before releasing
partial Evidence. If that pass fails, REA withholds the Evidence and reports
the record limit as a secondary diagnostic.
Partition extraction, companion-device contents, and
AVB verification are outside this inventory.

## Expand Android sparse images

`inspect-artifact` / `extract-artifact` recognize an Android sparse image
(`0xED26FF3A`) by magic, record its header and chunk counts, and expand it to
one `image.raw` child offline. RAW chunks are copied, FILL chunks repeated and
DONT_CARE chunks written as zeros; stored checksums are not verified. The
expanded child is classified again, so a sparse-wrapped boot image continues
to the Android boot image reader. See [Android sparse images](android-sparse-image.md).

## Inspect ext4 and EROFS images

`inspect-artifact` / `extract-artifact` list and extract the files in ext2,
ext3 and ext4 images such as `system.img` and `vendor.img`, with owners,
permissions and symbolic link targets. EROFS images are read the same way,
including files compressed with LZ4, DEFLATE or Zstandard. Nothing is mounted. See
[ext4 images](ext4-images.md) and [EROFS images](erofs-images.md).

## Inspect UBI images

`inspect-artifact` / `extract-artifact` recognize a UBI image or NAND dump by
its `UBI#` erase-counter header and inventory the eraseblock layout and volume
table without mounting anything. Each volume is reassembled from its logical
eraseblocks into `volumes/<name>`; a volume with a missing logical eraseblock
is inventoried and refuses extraction. UBIFS and SquashFS contents inside a
volume are not decoded. See [UBI images](ubi-images.md) for layout facts,
volume table checks, reassembly rules and verification scope.

## Inspect SquashFS images

`inspect-artifact` / `extract-artifact` recognize a SquashFS 4.0
little-endian image by its `hsqs` superblock at offset 0 and read it on every
host without Binwalk or Unblob. When a UBI volume, FIT image or archive member
contains a SquashFS image, inventory identifies it by its superblock as a
single entry; extract it from the outer container, then open the extracted
image directly to list or extract its contents. Directories, regular files and
symlinks become occurrences with their modes, ids and link counts; gzip,
Zstandard and LZ4 file contents are streamed on extraction. An xz, LZMA or LZO
image keeps its superblock facts with a named limitation. See
[SquashFS images](squashfs-images.md) for variants, validation and
verification scope.

## Inspect UF2 and DfuSe images

Use `inspect-artifact` / `inspect_artifact` on a UF2 file for each familyID's
address regions and its block numbering, or on a DfuSe file for its targets,
elements and DFU suffix, then `extract-artifact` / `extract_artifact` for one
raw file per region or element. A DfuSe suffix CRC mismatch follows
`integrity_policy`. Decoding is portable and requires no external tool. See
[UF2 and DfuSe images](../../uf2-dfuse.md).

## Inspect U-Boot FIT images

Use `inspect-artifact` / `inspect_artifact` on a U-Boot FIT (`.itb`) for its
images, declared load and entry addresses, configurations and verified hashes,
then `extract-artifact` / `extract_artifact` for one raw file per image.
Decoding is portable and requires no external tool. See
[U-Boot FIT images](../../fit-images.md).

## Inspect Android boot and vendor_boot images

`inspect-artifact` / `extract-artifact` recognize `ANDROID!` (header versions
0 through 4) and `VNDRBOOT` (vendor_boot versions 3 and 4) by magic. The root
records page size, component sizes, the command line, OS version and security
patch level when the header has them, the board name, and the header digest.
Children are the stored kernel, ramdisk, second stage, recovery DTBO, DTB,
vendor ramdisk table entries, bootconfig, and v4 signature. gzip, lz4, and
zstd are recorded from leading magic and left compressed. An AVB footer is
reported with its sizes and is not verified. `ANDROID!` does not say whether
the file was boot, init_boot, or recovery. Extract `dtb` and pass that file
to `inspect-devicetree`. See [Android boot images](../../android-boot-image.md).

### Android DTBO partition images

Standalone Android DTBO partition images (`0xd7b7ab1e`, table versions `0` and
`1`) expose child overlay entries (`dtbo-<index>.dtbo`) with `id`, `rev`,
version-1 compression flags (`none`, `zlib`, `gzip`, or `unknown`), custom
metadata words, and leading `0xd00dfeed` FDT magic checks. Compressed entries
remain untouched with explicit limitations; extract uncompressed entries to
run `inspect-devicetree`. See [Android DTBO partition images](../../android-dtbo.md).

## Inspect Android vbmeta images

`inspect-artifact` / `extract-artifact` recognize a standalone `vbmeta.img`
by the `AVB0` magic at offset 0. The root records the header, rollback index,
flags, release string, and each property, hashtree, hash, kernel command-line,
and chain-partition descriptor. Unknown descriptor tags are retained. The
authentication block, public key, and public key metadata are extractable
children. Signatures and digests are recorded and not verified. See
[Android Verified Boot vbmeta images](android-vbmeta.md).

## Inspect Qualcomm MBN images

`inspect-artifact` / `extract-artifact` recognize a legacy Qualcomm MBN boot
image by its header and payload sizes, with pointer checks for version 3.
The headers are 40 bytes for v3 and v5, and 48 for v6. Inventory lists the
header, code, signature, certificate-chain and v6 metadata regions. An ELF image whose program
headers declare a Qualcomm hash segment is inventoried as `qualcomm-mbn` with its hash
table and per program header hash offsets, while binary target resolution
still reads it as ELF. Signatures and certificates are located, not verified,
and hashes are not recomputed. See [Qualcomm MBN images](qualcomm-mbn-images.md).

## Inspect MCUboot images

`inspect-artifact` / `extract-artifact` recognize a little-endian `0x96f3b83d`
MCUboot image (`imgtool` / Zephyr / Mynewt / ESP-IDF MCUboot builds) by magic
and refuse legacy `0x96f3b83c` v1 images. Root facts record header sizes, load
address, flags, version, security counter, image dependencies, inline TLV
summaries, unverified signature metadata, and plaintext SHA-256/384/512 digest
checks over `header + payload + protected_tlv`. Encrypted images keep
`payload.bin` marked `encrypted` without exporting wrapped key bytes or
permitting extraction. See [MCUboot images](mcuboot-images.md).
