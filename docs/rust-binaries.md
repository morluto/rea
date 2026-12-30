# Rust binary dependency metadata

`inspect_rust_binary` / `inspect-rust-binary` answers which crate names,
versions, sources, and dependency edges are embedded by cargo-auditable in one
selected local executable, library, or WebAssembly module. It reads the file
without running it and requires no Rust installation, active binary target,
Hopper, Ghidra, or IDA.

```bash
rea inspect-rust-binary /absolute/path/to/application --json
```

The CLI resolves relative paths against the caller's working directory. MCP
requires an absolute filesystem path and preserves that exact selection:

```json
{
  "name": "inspect_rust_binary",
  "arguments": { "path": "/artifacts/application" }
}
```

## Observations

With `detail` omitted, the CLI and MCP sessions that retain Evidence and offer
`inspect_analysis_view` return complete Evidence inline when it fits the
[agent result budget](reference/limits-and-recovery.md#agent-result-budget),
which defaults to 32,768 compact JSON bytes.

For larger CLI results, the reply includes delivery facts and a summary when
the summary fits. Use `delivery.next` to page retained Evidence with
`rea inspect-analysis-view`. If the CLI cannot retain the result, use
`delivery.rerun.retained` to save it or `delivery.rerun.complete` to print it
inline on a new run.

MCP retains larger results and returns a summary when it fits and can be
retained. When the summary is withheld, MCP returns `resource_constraint`.
Follow `details.reported_limits.agent_budget.next` to page the retained result.

Use `--detail complete` on the CLI or `detail: "complete"` in MCP for full
inline Evidence above the agent result budget. The MCP transport limit still
applies. CLI `--detail summary` requires `--evidence_output`.

For a dependency question, select the needed records on the first call instead
of returning the complete graph:

```json
{
  "name": "inspect_rust_binary",
  "arguments": {
    "path": "/artifacts/application",
    "view": {
      "collection": "packages",
      "names": ["serde", "serde_derive"],
      "fields": ["name", "version", "source", "dependencies"]
    }
  }
}
```

`detail: "summary"` returns section ranges, root index, package and edge counts,
the number of packages participating in cycles, and the compiler-hash count.

For example, suppose package 0 lists dependencies `[1, 1]`, package 1 lists
`[2]` and package 2 lists `[1]`. In the summary, `auditable_metadata.counts`
reports `edges: 4` because both references from package 0 are retained.
The single cycle between packages 1 and 2 gives `cyclic_packages: 2`.
The complete record lists `cyclic_dependency_indices: [1, 2]`. Package 0
reaches the cycle but stays outside it.

A `view` selects compact delivery automatically;
combining it with explicit `detail: "complete"` is an input error. The complete
parent Evidence is retained in the MCP session and remains exportable. Subsequent
`inspect_analysis_view` calls accept that `parent_evidence_id`, or its portable
Evidence file, without reopening the binary:

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "ev_<parent digest>"
  },
  "view": {
    "kind": "rust",
    "collection": "edges",
    "from_indices": [12],
    "limit": 20
  }
}
```

Package filters accept exact `names`, `versions` and original `indices`; edge
filters accept original edge `indices`, `from_indices` and `to_indices`.
Filters intersect, and an empty filter array selects nothing. `offset` counts
matching records; `limit` defaults to 64. Pages may return fewer rows than
`limit` to fit the analysis-view byte budget. Follow `coverage.next_offset` with
the same filters and limit to continue; a single row that exceeds the view
budget by itself is returned alone if it fits the adapter's response limit.
If the filters and other page metadata exceed the budget even with no rows,
the view returns a resource constraint error. Retry with fewer filter values.
Pages retain original indices scoped to the parent Evidence, selected fields,
examined coverage and the next offset.
Default package fields omit dependency vectors; explicitly select
`dependencies` to obtain direct references. No dependency path is traversed.

The same parent also projects one CycloneDX 1.6 document with
`view: { "kind": "cyclonedx" }`. It reads no target bytes. See
[CycloneDX dependencies](guides/native/cyclonedx-view.md).

The CLI uses the same views and requires an exclusive output bundle for compact
delivery so the complete Evidence survives process exit:

```bash
rea inspect-rust-binary /artifacts/application --json \
  --view '{"collection":"packages","names":["serde"],"fields":["name","version"]}' \
  --evidence_output /artifacts/rust-evidence.json
```

Compact results distinguish complete embedded-record coverage from unknown
runtime dependency coverage. A missing section remains unknown rather than an
empty dependency set. Retained views describe the captured artifact digest;
they do not assert that the current file or running application is unchanged.

For example, compare two WebAssembly modules with `--detail summary --json`.
Both can report `coverage.status: "complete-within-view"` and
`coverage.total: 1` because the view contains one summary. Read
`source_coverage` and `summary.auditable_metadata` under
`summary.normalized_result` to tell what that summary covers.

| Module                                        | `source_coverage.embedded_records` | `summary.auditable_metadata`     |
| --------------------------------------------- | ---------------------------------- | -------------------------------- |
| No `.dep-v0` section                          | `"unknown"`                        | `null`                           |
| Valid compressed metadata with `packages: []` | `"complete"`                       | Object with `counts.packages: 0` |

In the complete result (`--detail complete --json`), the second module
retains `normalized_result.auditable_metadata.packages: []` and
`root_package_index: null`. A reader that substitutes zero for missing
counts loses this distinction.

ELF section names are resolved through the section-header string table.
Zlib- and Zstandard-compressed name tables are decoded within the native structural
budget. Zstandard decoding also uses a 128 MiB window limit.
If a name table uses unsupported compression, the result reports that
limitation and leaves `.dep-v0` presence unknown rather than reporting the
section absent.

The inline Evidence result contains the artifact path, SHA-256, byte length,
container format, architecture, word size, and byte order. `bits` is 32 or 64
for ELF, PE and Mach-O and `null` for
[WebAssembly](#webassembly-modules), in both complete and summary results; do
not coerce the null to a number. When a `.dep-v0`
section is present, `auditable_metadata` contains:

- `section_name`, `.dep-v0` for ELF, PE, and WebAssembly or `__DATA,.dep-v0`
  for Mach-O;
- `file_offset` and `section_bytes`, the exact file range of the dependency
  section in the selected artifact, including accepted PE file-alignment bytes;
  for WebAssembly, the custom-section payload after its name;
- `compressed_bytes`, the zlib stream length used for the inflate-ratio limit,
  and `uncompressed_bytes`;
- `format_version`, the embedded integer, or `null` when the field is omitted;
- `packages`, in the section's original order, with `name`, `version`, `source`,
  `kind`, `dependencies`, `features`, and `root`;
- `root_package_index`, the single package marked `root`, or `null` when none is marked;
- `dependency_edges`, pairs of package indices in package-then-dependency order;
- `cyclic_dependency_indices`, sorted unique indices that participate in a cycle.

An omitted `kind` stays `null`. The embedded format treats that omission as
runtime, and that default is not stored in the section. An omitted dependency
list is an empty array. An omitted `features` field is `null`, because it does
not establish whether features were empty or the producer did not record them;
an explicit empty array establishes an empty list. An omitted `root` flag is
false.
Historical [cargo-auditable 0.4 package records](https://github.com/rust-secure-code/cargo-auditable/blob/v0.4.0/auditable-serde/src/lib.rs)
may include the package `features` list; REA preserves those strings. That
version omitted empty feature lists during serialization, while version 0.5
removed the field entirely, as recorded in its
[changelog](https://github.com/rust-secure-code/cargo-auditable/blob/v0.5.0/CHANGELOG.md).

`rustc_commit` is present only when a `/rustc/<40-hex>/` path is found in
read-only data, or in the data section of a WebAssembly module; its
`evidence_kind` is `inferred`. For ELF, read-only
non-executable `PT_LOAD` file ranges are searched alongside read-only sections,
so an optional missing section-header
table does not remove this search source. An empty or unavailable section name
does not erase a section's validated read-only range: ELF defines the
[section-name index](https://gabi.xinuos.com/elf/03-sheader.html#section-header-table-entry)
separately from its type and flags, and
[string-table index zero](https://gabi.xinuos.com/elf/04-strtab.html) means no name.
REA preserves known empty names separately from unavailable names; an unavailable
name table still leaves `.dep-v0` presence unknown.
The hash is not a claim that that compiler produced the binary. Several
distinct hashes leave a single commit unknown. Windows builds join the rest of
the path with a backslash, as in `/rustc/<40-hex>\library\core`, and that form
counts too.

## WebAssembly modules

cargo-auditable stores the same zlib-compressed JSON in a WebAssembly custom
section named `.dep-v0`. For a version 1 core module, such as
`wasm32-unknown-unknown` or `wasm32-wasip1` output, the reader walks the
section framing without validating, instantiating, or executing the module.
The report's `format` and `architecture` are `wasm` and its `byte_order` is
`little`. `bits` is `null` because WebAssembly declares no container word size;
memory address types are not inspected, and the CLI does not substitute a
number. The Evidence subject format is `file`, as for `inspect_wasm_artifact`.

For damaged WebAssembly framing, `inspect-rust-binary --json` returns
`unsupported_target` with `details.format` set to `wasm`. The boundary
that the reader crossed determines `details.failure_kind`.

- `truncated` means the file ends inside the header, a section or its size
  field. Retrieve the complete module. A file cut inside the 8-byte module
  header reports `details.field` as `header` with the available and required
  byte counts. This includes a two- or three-byte file that matches the start
  of the `\0asm` preamble.
- `malformed` applies when a custom section fits in the file but its name
  or encoded name length exceeds the section, even at the end of the file.
  For example, a one-byte custom section containing only `0x80` reports
  `details.field` as `custom section name length`. Adding bytes after that
  section cannot complete the length within it.

A size that does not fit a 32-bit unsigned LEB128 integer, a non-UTF-8 custom
section name, a second `.dep-v0` section or a second data section is also
`malformed`.

WebAssembly components, such as `wasm32-wasip2` output, embed several core modules. They
are unsupported: no input selects one embedded module the way `architecture`
selects a universal Mach-O slice.

## Limits and failures

| Limit                     | Value                                         | Override                                                        |
| ------------------------- | --------------------------------------------- | --------------------------------------------------------------- |
| Selected file             | 2 GiB                                         | `producer_limits.input_bytes`                                   |
| Complete report           | 8 MiB                                         | `producer_limits.output_bytes`                                  |
| Compressed `.dep-v0` zlib | 1 MiB (at most the largest Buffer)            | `max_compressed_dependency_bytes`                               |
| Inflated JSON             | Smaller of 8 MiB and 64 × the consumed stream | `max_inflated_dependency_bytes`, `max_dependency_inflate_ratio` |
| Distinct rustc hashes     | 64                                            | `max_rustc_hashes`                                              |
| WebAssembly sections      | 65,536 (at most 16,777,216)                   | `max_wasm_sections`                                             |

For a `resource_constraint` during inflation, check
`details.limit.parameter` before adjusting either limit. For example,
a WebAssembly module with a 94-byte zlib stream that expands to 1,092
bytes needs both a sufficient ratio and enough output bytes.

```sh
rea inspect-rust-binary sample.wasm --max-dependency-inflate-ratio 12 --max-inflated-dependency-bytes 1092 --json
```

| Ratio | Inflated byte limit | Result                                                         |
| ----- | ------------------- | -------------------------------------------------------------- |
| 11    | 1092                | `max_dependency_inflate_ratio` limits output to 1,034 bytes    |
| 12    | 1091                | `max_inflated_dependency_bytes` stops inflation one byte short |
| 12    | 1092                | Success with `auditable_metadata.uncompressed_bytes: 1092`     |

Raising the compressed byte limit alone leaves both checks in place.

If the `.dep-v0` zlib stream ends inside its header, compressed data or
checksum trailer, `inspect-rust-binary --json` reports `unsupported_target`
with `details.format` set to `rust-auditable` and `details.failure_kind` set
to `truncated`. When `details.field` is `section`, `details.offset` points to the
start of the compressed payload. It does not locate the first missing byte.
Obtain a complete copy of the binary. A corrupt stream instead reports
`malformed`.

If the reader reaches `max_compressed_dependency_bytes` while more bytes
are available, it reports `resource_constraint`. Retry with a larger
`--max-compressed-dependency-bytes` value.

Empty sections, nonpadding bytes after a zlib stream, invalid JSON, duplicate
object fields, unknown fields, dependency
indices outside the package list, more than one root package, and compressed
dependency sections are typed failures. A cycle is reported and is not walked.

For PE images with `VirtualSize` zero, the raw-size fallback can include file
alignment bytes. REA excludes a zero suffix only when the raw section size is
the zlib stream length rounded up to the declared `FileAlignment`; nonzero or
oversized suffixes and truncated streams remain failures.

A missing section returns success with `auditable_metadata: null` and a
limitation. Absence of `.dep-v0` does not mean the binary has no dependencies.
The known revisions are 0, 1, 2 and 8, as listed in the
[auditable-serde schema](https://github.com/rust-secure-code/cargo-auditable/blob/v0.7.8/auditable-serde/src/lib.rs);
cargo-auditable 0.7.8 writes revision 2 when it reads `cargo metadata`, as its
[changelog](https://github.com/rust-secure-code/cargo-auditable/blob/v0.7.8/cargo-auditable/CHANGELOG.md) records.
Unknown embedded format revisions are retained in `format_version` and
interpreted using the highest known preceding revision, following the
cargo-auditable schema. The output includes a limitation that identifies this
fallback and notes that the particular revision has not been independently
verified. An omitted revision remains `null` and follows revision 0 semantics.
Embedded names and versions are file content. They do not authenticate the
packages or the compiler.

ELF, PE, thin Mach-O, one selected slice of a universal Mach-O, and
WebAssembly core modules are the supported containers.
A universal (FAT) Mach-O needs `architecture` (`x86`, `x86_64`, `arm`, `arm64`,
`arm64e` or `arm64e.x1`; CLI `--architecture`). REA reads its own FAT table, without `lipo`,
rejects a table whose slices overlap, and validates the selected slice's range,
alignment and Mach-O header CPU against the table. The result keeps the
universal file as `artifact` (its SHA-256 and size), adds `selected_slice` with
the slice offset, length, raw CPU type/subtype and the FAT table digest, and
reports the section and rustc-path offsets as a file offset inside that slice.
Without `architecture`, or when the file has no slice of that CPU family, the
request fails on `architecture` and lists the slices present. A CPU family with
one slice is selected by its family name, so `arm64` also reads a lone `arm64e`
slice; `arm64e` and `arm64e.x1` each read only a slice of that subtype, as
`lipo -thin` does. When several slices share the family, the value must name
the slice's subtype: `arm64` reads the `arm64` (or `arm64v8`) slice,
`arm64e` the `arm64e` slice, `arm64e.x1` the `arm64e.x1` slice, and `x86_64`
the canonical `x86_64` slice. Capability bits are ignored when subtypes are
compared. REA does not choose a slice by preference. When no slice or several
slices carry the named subtype, the request fails on `architecture` and names
any other value that selects exactly one verified slice. Other subtypes,
such as `x86_64h` and the `x86` (i386) and 32-bit `arm` subtypes, have no value
of their own; they are read only as the only slice of their family.
`limitations` lists the same-family slices that were not read and the value, if
any, that selects each. A slice whose Mach-O header does not match its FAT
declaration, such as a different CPU subtype, is listed as unverified, and no
value is offered for it. `architecture` on any other image is rejected rather
than ignored.

Package and dependency counts are checked against the minimum required JSON
representation before graph allocation or schema cloning. Oversized graphs
report the output byte budget.

The inferred compiler-path facet keeps at most `max_rustc_hashes` distinct
hashes by default (64). Reaching that selection leaves the dependency report
available and adds `rustc_commit.coverage` with partial status and the effective
limit. Increase `max_rustc_hashes` (CLI `--max-rustc-hashes`) on the next call
to retain a larger prefix; no restart is required. The complete-report byte
allowance still applies. Optional compiler paths are shortened before they can
displace independently observed dependency facts.

The synchronous WebAssembly section walk admits at most `max_wasm_sections`
section payloads (default 65,536, at most 16,777,216; see
[limits and recovery](reference/limits-and-recovery.md#native-table-structure-budget)).
A further section with a valid length and file extent triggers a `cpu` resource
constraint whose `details.limit` names `max_wasm_sections`. Raise
`max_wasm_sections` (CLI `--max-wasm-sections`) on the next call. The walk
stops at the first excess, so no `required_value` is reported. Invalid lengths
and truncated extents retain their format diagnosis at the limit.
`producer_limits` does not raise it.

Reader architecture names remain verbatim in the report. Evidence subjects use
the recognized canonical family: `386` maps to `x86`, `amd64` to `x86_64`, and
`ppc` to `powerpc`. Unknown families such as `ppc64` remain unknown rather than
being inferred from a related spelling.

`producer_limits.input_bytes` and `output_bytes` accept positive safe integers
and apply to the next call without restarting REA, for example
`--producer-limits '{"input_bytes":536870912,"output_bytes":16777216}'`. Graph
expansion and compiler-path retention share the report allowance. Raising it
does not raise the dependency-parser budgets, parser nesting or transport
budgets. Those budgets are `max_compressed_dependency_bytes`,
`max_inflated_dependency_bytes` and `max_dependency_inflate_ratio` (CLI
`--max-compressed-dependency-bytes`, `--max-inflated-dependency-bytes`,
`--max-dependency-inflate-ratio`). See
[limits and recovery](reference/limits-and-recovery.md#producer-limits).
When PE file alignment adds padding, the reader learns the exact consumed
stream length only after inflation completes. If inflation stops first, the
refusal names the parameter that bounded allocation: the ratio when the stored
extent is below the absolute cap, otherwise `max_inflated_dependency_bytes`.
`required_value` is omitted because the consumed length is still unknown. If
inflation completes, the ratio check uses the consumed stream length and
reports that ratio as `required_value` when it is the binding cap.
