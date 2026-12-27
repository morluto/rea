# Static CUDA and HIP code objects

`inspect_gpu_code_objects` answers which GPU targets and kernel declarations a
local artifact carries. It reads ELF/PE sections, standalone CUDA fatbins,
CUBIN/PTX, AMDGPU HSA and PAL code objects and Clang HIP bundles, including
CCOB v1/v2/v3. It neither executes the
artifact nor invokes CUDA/ROCm tools. GPU execution, SASS disassembly and host
launch correlation remain outside coverage.

The `objects` collection also reports [DXBC and SPIR-V header candidates](guides/native/shader-bytecode.md)
in read-only PE, ELF and thin Mach-O data sections. Candidate rows carry
section and byte locations and are excluded from target aggregates.
The scan counts section bytes against `max_work_bytes` and header probes
against `max_parser_visits` across the inspection. Check discovery coverage
for an incomplete scan.

## Inventory targets

Start with a target inventory. MCP defaults to `detail: "summary"`, which
retains complete Evidence and returns the selected page:

```json
{ "path": "/artifacts/library.so", "view": { "collection": "targets" } }
```

Target rows aggregate inventoried payloads and distinguish an unrequested kernel
analysis from a complete or partial one. `objects` pages expose exact object
IDs, compression declarations and encoded/header locations. Fields, exact
filters, batch IDs and stable pagination select the facts delivered. IDs are
positional within the recorded artifact SHA-256. Selecting `object_ids` in a new
inspection requires `expected_sha256` from that inventory; a changed file is
rejected before selected payloads are parsed.

`target` is the inventory declaration used for selection; `payload_target` is
the independently observed inner declaration when available. Object pages keep
both values, their kind, `target_consistency` and inspection coverage even with
selected fields.

| `target_consistency` case                 | Result                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------- |
| Conflicting base architectures            | Both values kept; object, report and target coverage partial; kernels annotated |
| CUBIN flags give only a base architecture | `base-only`; feature-profile agreement, including `a`/`f` variants, unknown     |
| Standalone declaration                    | `single-source`                                                                 |
| Payload not examined                      | `unexamined`                                                                    |
| Unresolved feature comparison             | `unknown`                                                                       |

An exact AMDGPU target is normalized at its note owner for comparison with a
Clang bundle declaration; raw values remain intact.

Target filters select inventory declarations. An unselected payload's inner
target remains unexamined, so an empty filtered result does not establish that
no enclosed code declares that target. Discovering every inner declaration
requires decoding those payloads.

For example, suppose a CUDA fatbin has one record tagged `sm_90` and
its PTX declares `.target sm_80` with one entry named `add_one`. Compare
the same file with each inventory filter.

```sh
rea inspect-gpu-code-objects demo.fatbin --analysis kernels --targets '["sm_80"]' --detail complete --json
rea inspect-gpu-code-objects demo.fatbin --analysis kernels --targets '["sm_90"]' --detail complete --json
```

Both results retain `normalized_result.objects[0].target: "sm_90"`.
The first returns `kernels: []` with `inspection: "not-selected"` and
`payload_target: null`. The second finds `add_one` and reports
`payload_target: "sm_80"`, `target_consistency: "conflict"` and
`inspection: "partial"`. If a kernel is unexpectedly missing, check
the object rows for skipped records and retry without `--targets`.

## Containers and compression

HIP bundle IDs retain the declared processor and v2-v3 `+feature` suffixes for
exact selection. If a recognized AMDGPU bundle ID does not expose a target, the
bounded note discovery used for standalone AMDGPU files establishes it before
filtering; those reads share the inspection work budget. HIP bundle and
metadata note recognition accept the legacy `amdgcn` triple and LLVM's `amdgpu`
subarchitecture triples, including generic processors such as `gfx11-generic`
and `gfx9-4-generic`. Notes with an empty or explicit `unknown` environment are
compared the same way and keep their raw triple spelling.

A HIP target ID identifies a toolchain target, not its payload representation.
Recognized raw or wrapped LLVM bitcode is `unsupported` for kernel metadata,
with the bundle ID, range and selected payload digest retained. Bitcode validity
and inner targets remain unexamined; malformed recognized ELF reports
`malformed`. Standalone bitcode is outside GPU container coverage.

Supported codecs are CUDA raw LZ4 blocks and Zstd, and CCOB zlib/Zstd. Unknown
versions or codecs retain their declarations with explicit limitations. Lengths
are checked before decoding, and CCOB's truncated MD5 is verified against the
decoded bytes.

- **CUDA.** The legacy fatbinary compression flag is retained as an unsupported
  codec with its encoded and decoded extents; compressed bytes are not treated as
  PTX text. A declared decoded length beyond the exact integer range of
  `decoded_size` keeps the encoded range and reports the exact length in a
  limitation. Kernel decoding reports `capacity` when a selected entry with
  a supported codec exceeds the effective decode budget.
- **CCOB signature.** Only the exact four bytes `CCOB` are accepted;
  high-bit-corrupted bytes are not decoded as ASCII.
- **CCOB v1** stores no total size, so the completed zlib or Zstd stream
  determines its encoded extent. Embedded `CCOB` text is ordinary compressed
  data, and zero-byte alignment after the stream belongs to neither payload. If
  decoding fails or the codec is unsupported, a later `CCOB` marker is only an
  uncertain recovery candidate; the row keeps that limitation and discovery
  remains partial. Interrupted observations omit unfinished v1 rows.
- **CCOB v2 and v3** declare the full encoded extent. A decode that exceeds the
  output budget reports `capacity`, and inspection can continue at the next
  bundle. A v3 decoded length outside the exact integer range of `decoded_size`
  leaves that field null with a limitation.

A recognized CUDA fatbin, Clang bundle or CCOB container whose header ends
before its fixed fields is refused as a truncated target failure (`format`
`cuda-fatbin` or `hip-bundle`, `offset` at the container start, `field: "header"`,
and `available_bytes`/`required_bytes`). A selected file that ends inside one
of those magics is refused the same way, with the minimum header size as
`required_bytes`: 16 for CUDA fatbin, 32 for a Clang bundle and 20 for CCOB.
A longer file that differs inside a magic stays `unsupported`. An
unsupported CCOB version remains
`unsupported`; a short Clang bundle directory after a complete header stays
`malformed`. For CUDA fatbins and CCOB v2/v3 with a complete header but a
short declared payload, `field: "payload"` locates the payload start and the
byte counts exclude the header.

The declared decoded length bounds decompression. An understated length can
stop decoding before the codec completes, leaving any subsequent recovery extent
unknown; the decoder does not raise its allowance to prove the bad declaration.
A terminal capacity row qualifies its retained range as the containing tail and
does not infer siblings.

`cuda_target_header` retains the OS ABI, normalized raw `e_flags` and exact
header location, validated against its CUBIN object. CUDA OS ABI `0x33` and the
observed `0x41` flags layout use different architecture fields and are decoded
by one ABI-aware owner. Unrecognized layouts keep the header and an unknown
target rather than inventing an SM label.

## Decode kernels

Decode selected targets and return a kernel page in the same call:

```json
{
  "path": "/artifacts/library.so",
  "analysis": "kernels",
  "targets": ["sm_100"],
  "view": {
    "collection": "kernels",
    "names": ["kernel_name"],
    "fields": [
      "name",
      "parameter_count",
      "parameter_bytes",
      "parameters",
      "registers",
      "shared_bytes"
    ]
  }
}
```

Only selected payloads are decoded. Other inventory entries remain with
`not-selected` states, and overall payload coverage stays partial. An empty
kernel page proves no matching retained fact, not that an unexamined payload
contains no kernel. Missing fields are null.

Kernel representations have different meanings:

- **PTX** reports parameter declarations and virtual registers.
  - Shared bytes cover supported static declarations inside the entry, not
    module shared memory, dynamic allocation or physical device resources.
  - PTX 1.0–1.3 declares entry parameters in the body; PTX 1.4 and later uses
    the entry parameter list. Entry-scoped `.pragma` statements before the body
    neither end the declaration nor suppress its body resources.
  - The effective target is the highest-numbered module-scope `.target`,
    including directives after entries. `.target compute_xx` is retained as
    written and compared as its NVIDIA-defined synonym `sm_xx`. Unsupported or
    conflicting target profiles leave the target unknown.
  - Scalar register counts include each bare or `%`-prefixed name and each
    parameterized range, including compact keywords such as `.reg.b32`.
    `.callprototype` formal parameters are excluded.
  - Parameter layout accepts spaced, joined and partly joined pointer
    qualifiers, and alignment before or after the scalar type. A pointer's
    `.align` describes the pointed-to memory, not the parameter's layout.
    Parenthesized or multidimensional array extents, and unsupported
    qualifiers, keep the parameter name and following declarations but yield no
    layout.
  - Unsupported declaration forms, overflowing totals, unsupported layouts and
    unknown shared-memory declarations keep their known facts with an unknown
    value, explicit limitations and partial coverage.
- **CUBIN** identifies CUDA entry symbols and reads numeric `nv.info` records,
  including V2 kernel-parameter sizes, and native section declarations. A
  kernel whose `nv.info` section has no parameter-area record (parameter info,
  bank, offsets or size), as nvcc emits for a kernel without parameters,
  reports zero parameters and zero parameter bytes. Global
  register declarations also cover compilers that leave the older text-section
  register field empty. Conflicting register declarations keep the physical
  count unknown, preserve the kernel's other facts, and mark object, report and
  target decoding coverage partial. Missing symbol tables or unresolved section
  names also make that coverage partial even when some kernel facts survive.
- **AMDGPU** processor identity comes from `EF_AMDGPU_MACH` in ELF `e_flags`,
  so known processors are selectable even when no note declares a target. Only
  the processor is reported; version-specific feature flags are not
  interpreted. Unknown processor values remain unknown, and a conflict between
  ELF flags and note metadata leaves the processor unresolved.
  `amd_target_metadata` keeps the raw ELF `os_abi` and the runtime `abi` it
  declares, which alone selects the note schema:

  | `os_abi` | `abi`     | Metadata                                           |
  | -------- | --------- | -------------------------------------------------- |
  | 64       | `amdhsa`  | `amdhsa.kernels` notes become kernels              |
  | 65       | `amdpal`  | `amdpal.pipelines` notes become `amd_pal_metadata` |
  | 66       | `mesa3d`  | Notes unexamined; the object is `unsupported`      |
  | Other    | `unknown` | Notes unexamined; the object is `unsupported`      |
  - **HSA** reads v3+ MessagePack notes; legacy YAML metadata is unsupported.
    Argument counts include hidden ABI arguments when present; SGPR/VGPR counts
    and fixed group/private segment sizes keep their declared meanings.
  - **PAL** graphics and compute pipelines declare no HSA kernels, so kernel
    analysis reports no kernels for them. It reports the `amdpal.version` and,
    per pipeline, its name, type, API, API shader stages with their hardware
    mapping, and each hardware stage's entry point, entry point symbol,
    SGPR/VGPR/AGPR counts, wavefront size, LDS size and scratch memory size.
    Stage names and values are kept as declared; absent fields are null. A
    value of an unexpected type is null with a limitation and partial
    coverage. Register settings, hashes and other pipeline keys are not
    interpreted. A PAL object without a MessagePack note, or with only the
    legacy register-pair note, is `unsupported` with its target retained.
  - Corrupt MessagePack and violated container shapes, such as a pipeline list
    that is not an array, are `malformed`. Note failures preserve earlier parsed
    declarations, including earlier pipelines, and the original failure reason.

Standalone PTX recognition scans up to `max_report_bytes` (default and maximum
16 MiB), allowing leading comments and whitespace, after which `.version` must
be the first module token. Inventory and
kernel inspection use strict UTF-8 and reuse a complete, valid scan. Invalid
encoding can leave a recognizable PTX object with an unknown target. A file
longer than the scan budget, including one that ends mid-character at the
budget, gives partial discovery. An unmatched `}` or a body still open at the end
of the text also leaves the target unknown, matching the unbalanced body that
kernel inspection rejects.

## Read PTX text

Each selected PTX payload becomes a retained UTF-8 text artifact with a SHA-256,
byte length and source coordinates. Compact replies omit it. Read it with
`inspect_analysis_view` and the parent Evidence ID from the compact receipt:

```json
{
  "source": { "kind": "retained-evidence", "evidence_id": "ev_..." },
  "view": {
    "kind": "gpu-code-objects",
    "collection": "ptx",
    "object_id": "...",
    "offset": 0,
    "limit": 4096
  }
}
```

Text offsets use UTF-16 code units and must fall on Unicode scalar boundaries.
A page can return fewer units than `limit` to keep the text, metadata and
view digest within 1 MiB. Continue at `coverage.next_offset` until it is null.
Complete Evidence retains the selected text. Use `export_evidence_bundle`
for its portable source record. Historical pages never reopen the input file.

## Locations

A location with `container_id: null` uses original file offsets. Other locations
use that inventoried object's decoded byte coordinates; follow its parent,
encoded location and digest back to a native section and the original file.
Decoded offsets are never presented as file offsets. Reads from an ELF or PE GPU
section stay within its declared extent, so neighboring section bytes cannot
complete a truncated embedded bundle header.

## CLI

With `--detail` omitted, the CLI returns complete Evidence when it fits the
[agent result budget](reference/limits-and-recovery.md#agent-result-budget).
For larger results, follow `delivery.next` to page the retained Evidence.
The reply can omit the summary if it also exceeds the budget. With
`--no-retain`, an oversized result can have `delivery.retained: "not-retained"`
and no paging call. Pass `--detail complete` when a script needs the full
kernel list inline.

To select a page with `--view`, supply `--detail summary` and a new
`--evidence_output` path:

```sh
rea inspect-gpu-code-objects /artifacts/library.so --analysis kernels \
  --targets '["sm_100"]' --detail summary \
  --view '{"collection":"kernels","names":["kernel_name"]}' \
  --evidence_output /analysis/library-gpu.evidence.json --json
```

## Work and limits

The full-file SHA-256 always streams every byte, so this is not a header-only
workflow. Inventory then reads bounded native directories and bundle headers;
CCOB requires decompression to find its inner directory. Kernel analysis reads
selected payloads. `bytes_read` includes hashing and later descriptor reads.

| Resource                                                                                      | Default | Per-call parameter (range)                  |
| --------------------------------------------------------------------------------------------- | ------- | ------------------------------------------- |
| Active inspections                                                                            | 1       | Fixed (`measuredExhaustion`)                |
| Each input or output buffer                                                                   | 128 MiB | `max_object_bytes` (1 byte to 128 MiB)      |
| Payload input, decoded output, native-section and AMDGPU note/structure reads, per inspection | 512 MiB | `max_work_bytes` (1 byte to 512 MiB)        |
| Retained facts, including selected PTX and Clang directories                                  | 16 MiB  | `max_report_bytes` (1 byte to 16 MiB)       |
| Native tables; decoded section names (each)                                                   | 16 MiB  | `max_structure_bytes` (64 bytes to 512 MiB) |
| AMDGPU ELF note source bytes                                                                  | 8 MiB   | `max_metadata_bytes` (1 byte to 8 MiB)      |
| Standalone PTX recognition scan                                                               | 16 MiB  | `max_report_bytes` (1 byte to 16 MiB)       |
| Clang entries, PTX kernels/parameters, AMDGPU container entries                               | 65,536  | `max_parser_entries` (1..65,536)            |
| Tokens per PTX parameter declaration                                                          | 128     | Fixed syntax limit                          |
| CUDA ELF record/symbol visits; AMDGPU aggregate values                                        | 262,144 | `max_parser_visits` (1..262,144)            |
| Clang bundle ID, PTX token, AMDGPU string/binary scalar                                       | 65,536  | `max_token_bytes` (1 to 65,536 bytes)       |
| CUDA ELF cumulative metadata section reads                                                    | 128 MiB | `max_object_bytes` (1 byte to 128 MiB)      |
| CUDA ELF temporary index facts (serialized-size accounting)                                   | 16 MiB  | `max_report_bytes` (1 byte to 16 MiB)       |
| Container / AMDGPU MessagePack nesting depth                                                  | 8 / 32  | Fixed (`representation` allowance)          |
| Retained view page                                                                            | 1 MiB   | Page target with single-row fallback        |

A retained GPU view returns an oversized row on its own and gives the next
offset when more rows match. MCP's separate response limit still applies. If a
page exceeds that limit, read or export the complete parent Evidence using its
retained Evidence ID.

Payload work is reserved before reading or allocating, and a capacity refusal
does not reread an aliased payload. Top-level budget refusals
return `code: "resource_constraint"`. For an adjustable budget, `details.limit`
names the parameter. For a single Clang bundle with IDs of 25 and 31 bytes,
a 4-byte budget stops at the first ID and reports `details.reported_limits.lower_bound`
of 25. A 25-byte budget reaches the final ID and reports `required_value: 31`.
If the measured requirement exceeds the parameter maximum,
`details.refusal.kind` is `fixed_ceiling` and the response
omits `details.limit`. A 65,537-byte ID exceeds the 65,536-byte maximum even
when the caller selected a smaller budget.

One file can contain several Clang bundles. A header count gives a lower
bound for `max_parser_entries` because later bundles can declare more entries.
An oversized ID gives a lower bound for `max_token_bytes` until the final ID
of a bundle known to reach the end of the input.

If a Clang directory exceeds `max_report_bytes`,
`details.reported_limits.lower_bound` includes the remaining entry headers.
Unread IDs can add bytes. Even at the last entry, the retained report
also needs space for object facts, so the refusal omits `required_value`.
A lower bound above the parameter maximum also produces a `fixed_ceiling`.

Per-object payload, metadata, visit and nesting limits retain sibling observations
and record `inspection: "capacity"` with the budget name in `limitations`. AMD note
discovery also bounds depth and container and string allocations, and shares the
per-call `max_parser_visits` allowance (default and maximum 262,144) across
all of a code object's notes, which also bounds the PAL pipeline facts expanded
from them; standalone AMD targets are read from those
notes before target selection, and kernel analysis reuses the parsed
declarations. CUDA ELF limits are checked before index growth and are not claims
about JavaScript heap size. Equivalent scoped metadata ranges and repeated equal
register declarations are coalesced; conflicting values remain unknown.
Parameter sections are parsed once per ELF. Resource refusals and interrupted
observations preserve known facts and explicit uncertainty.
