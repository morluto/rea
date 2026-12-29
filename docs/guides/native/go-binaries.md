# Go binary build metadata

`inspect_go_binary` / `inspect-go-binary` answers which Go compiler version,
modules, replacements and build settings are embedded in one selected local
executable or library. It reads the file without running it and requires no
Go installation, active binary target, Hopper, Ghidra or IDA.

If a stable read completes but descriptor finalization fails or receives
cancellation, the error retains the selected path, SHA-256 and byte length as
a `file-snapshot-hash` partial observation. It does not claim that Go metadata
was decoded. Failed cleanup stays incomplete until its exact owner confirms
release; cancellation keeps the caller's reason.

```bash
rea inspect-go-binary /absolute/path/to/application --json
```

The CLI resolves relative paths against the caller's working directory. MCP
requires an absolute filesystem path and preserves that exact selection:

```json
{
  "name": "inspect_go_binary",
  "arguments": { "path": "/artifacts/application" }
}
```

If the MCP session retained the complete Evidence, you can query dependency
versions without reopening the file. Set `source.evidence_id` in
`inspect_analysis_view` according to the shape of the `inspect_go_binary`
reply from that session.

- For complete Evidence, use `evidence_id`.
- For an explicit `detail: "summary"` request for build identity and counts,
  use `normalized_result.parent_evidence_id`.
- If you omit `detail` and the complete result exceeds the agent result budget,
  use `delivery.evidence_id`. The summary is nested under `summary` in this reply.

```json
{
  "name": "inspect_analysis_view",
  "arguments": {
    "source": {
      "kind": "retained-evidence",
      "evidence_id": "ev_<parent digest>"
    },
    "view": {
      "kind": "go",
      "collection": "dependencies",
      "paths": ["golang.org/x/crypto"],
      "fields": ["path", "version", "replacement"],
      "offset": 0,
      "limit": 10
    }
  }
}
```

Go views support `dependencies` (exact `paths`), `settings` (exact `keys`) and,
when collected with `include_string_literals: true`, `string_literals` (exact
`values` and substring `contains`), plus optional original `indices`, field
selection, and pagination. Filters intersect; empty filter arrays select no rows
and `fields: []` returns only row identity. Each row keeps its original `index`,
scoped to the parent Evidence and collection; duplicate module paths and setting
keys keep distinct indices. Page offsets count matching records. Pages may
return fewer rows than `limit` to fit the analysis-view byte budget. Follow
`coverage.next_offset` with the same filters and limit to continue; a single row
that exceeds the view budget by itself is returned alone if it fits the
adapter's response limit. Exhausting
retained rows does not establish complete runtime dependencies or string
coverage. Original bytes, unknown lines and all complete metadata remain in the
parent and can be exported as an Evidence bundle.

The dependency `paths` filter matches the original module path. For
example, suppose the only dependency is `example.com/dependency` at
`v1.2.3` and the build replaces it with `../dependency`. Compare these
filters in the view above.

| `paths`                      | `coverage.status` | `page.rows`                                              |
| ---------------------------- | ----------------- | -------------------------------------------------------- |
| `["../dependency"]`          | `empty`           | No matches                                               |
| `["example.com/dependency"]` | `page`            | One row with `replacement.path` equal to `../dependency` |

If you know only the replacement path, omit `paths`, request
`fields: ["path", "version", "replacement"]` and check `replacement.path`
on each returned page. The original version describes the dependency
declaration and does not identify the contents of the local directory.

The same parent projects a CycloneDX 1.6 document with
`view: { "kind": "cyclonedx" }`. It reads no target bytes. See
[CycloneDX dependencies](cyclonedx-view.md).

One-shot CLI summaries save complete Evidence before returning the projection:

```bash
rea inspect-go-binary ./application --detail summary --evidence_output ./go-evidence.json --json
```

`--evidence_output` is required for CLI summary delivery and never overwrites an
existing file. `inspect_go_binary` uses the shared
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget)
for automatic delivery and recovery. Follow `delivery.next` to page a saved
result; if no copy was saved, rerun with a new `--evidence_output` path from
`delivery.rerun.retained`. On MCP, follow
`details.reported_limits.agent_budget.next` when the retained summary is
withheld; sessions without retention and explicit `detail: "complete"` deliver
complete Evidence within the transport limit. `detail: "summary"` retains the
complete result and returns its summary.

[Measured workflows](https://github.com/morluto/rea/blob/42e1a17d6e6c0487f17be0bae248553c4caba7f7/experiments/analysis-efficiency/go-build-views.md) include
catalog repetition and extra calls. Identity/count questions benefit from a
single summary. In the tested Codex full-catalog configuration, a compound
question about identity and one dependency uses fewer tokens in captured request JSON with
one complete inspection than with a summary followed by a lookup. The complete
reply remains useful for that initial question; retained views support later
selected reads. Token figures are serialization estimates, not model usage.

## Observations

The inline Evidence result contains the artifact path, SHA-256, byte length,
container format, architecture, word size and byte order. A recognized
`build_info` record contains:

- `go_version`, preserved as embedded UTF-8 text rather than forced into a
  semantic version, or `null` when the embedded bytes are not UTF-8;
- `go_version_bytes_base64`, preserving the exact compiler-string bytes;
- the header's exact file offset, and exact file offsets and byte lengths for the
  compiler string and module string;
- `module_text`, the decoded module-information body, or `null` when the complete
  body cannot be represented as UTF-8;
- `module_bytes_base64`, the original module-string bytes including Go framing;
- `module.path`, the embedded package path;
- `module.main`, the main module's path, version, checksum and optional
  replacement;
- `module.dependencies`, with the same fields and their original order;
- `module.settings`, retaining ordered key/value entries and duplicate keys;
- `module.unparsed_lines`, `module.unparsed_line_bytes_base64` and
  `module.complete`, which says whether every present module-text line was
  parsed. It does not establish that the dependency inventory is complete.

Missing checksums are `null`; empty fields and development/local replacement
versions remain unchanged. Build settings such as `GOOS`, `GOARCH` or `vcs.revision`
are reported when present. Their absence does not establish a build choice.
Go strings may contain arbitrary bytes. Non-UTF-8 records remain available as
base64 while other decodable module records are still reported; the reader does
not insert replacement characters or reject the entire artifact for those
strings.

When no main-module (`mod`) record was decoded, `module.main` is `null` and
dependency coverage is unknown. Successfully decoded dependency records remain
visible. GOPATH-mode builds may contain only a package `path` and build settings;
their empty dependency array does not establish the absence of dependencies.
The result's limitations state this explicitly. A module-mode build with a main
module record and no dependency records has an observed empty dependency list.

When `include_string_literals: true` (CLI `--include-string-literals`, optional
`max_string_literals` / `--max-string-literals`, default `2000`)
is selected, `string_literals` reports `evidence_kind: "inferred"` alongside
printable UTF-8 literals referenced by word-aligned two-word
`(ptr, len)` string headers in non-executable initialized data. Because Go packs
read-only string data contiguously without NUL terminators, slicing by `(ptr, len)`
recovers exact literal boundaries instead of concatenated C-string runs. Each
target slice (default `1`–`4096` bytes) must stay within a single read-only mapped
section or segment, decode as printable UTF-8 (`\t`, `\n`, `\r`, joiners
`U+200C` / `U+200D` and printable Unicode scalar values, excluding control and
other format characters), and fit within
a default 64 MiB header-scan budget and 512 KiB aggregate string budget
(`truncated: true` when capped). Select `max_string_literal_bytes`,
`max_string_bytes`, `max_string_header_scan_bytes`, or `max_string_candidates`
to change these independent budgets. Length limits apply to structurally admitted
ranges before their contents are read. Only printable candidates fill the
retained-candidate budget. Their CLI flags use hyphens, for example
`--max-string-literal-bytes 16384`. `limits_reached` names exhausted controls;
increase those controls for a new inspection of the same complete artifact. Compiler-inlined or
stack-constructed strings without static headers, unapplied relocation addends
and Mach-O `LC_DYLD_CHAINED_FIXUPS` pointer encodings are noted in `limitations`.

### Count string locations and references

REA groups headers by the file offset and byte length of the referenced
slice. Equal text can therefore appear in several rows. For example, suppose
two headers point to the four bytes `ping` at offset 8192 and a third points
to another copy at offset 8196. The result has two `items` with the same
`value` and respective `reference_count` values of 2 and 1.

Check `limits_reached` when `truncated` is true. In this example,
`--max-string-literals 1` returns one row with `discovered_count: 2`.
Using `--max-string-candidates 1` instead also returns one row, but
`discovered_count` is 1 because the second location was excluded during
discovery. Raise the candidate limit before comparing location counts.

## Supported boundary

The built-in TypeScript reader supports ELF, PE and thin Mach-O images, and one
selected slice of a universal Mach-O, with Go's inline or historical pointer
build-info encoding. Source ranges refer to the original stable file snapshot,
including pointer-backed strings. The shared native container owns address
mapping, including file-backed PE headers. A descriptor or string can cross
adjacent mappings when their virtual addresses map to physically contiguous
file bytes with the same translation. Gaps, conflicting aliases, zero-fill
aliases and noncontiguous string source bytes cannot establish a single source
range and are refused. Native export C strings use the same mapping checks but
can join multiple source chunks because their result has no single-span source
contract. Legacy pointer-backed fields are decoded at
the width declared by Go's build-info record, independently of the image's ELF
class. It does not scan arbitrary byte strings as compiler metadata.

Legacy string descriptors and contents may use the declared file-backed PE
headers. A descriptor or string may also cross adjacent loader mappings when
their virtual ranges cover every requested byte and identify one contiguous
file range. Gaps, conflicting file aliases and nonempty zero-fill overlap remain
invalid. Discovery policy and the aggregate 1 MiB string-content limit are
unchanged. These are static reads over REA's native mapping facts; they do not
establish Windows/Linux loading or parity with Go's standard reader, whose
[Go 1.24.0 ELF/PE readers](https://github.com/golang/go/blob/go1.24.0/src/debug/buildinfo/buildinfo.go#L445)
read within individual segments or sections. The historical two-word string
descriptor follows the
[Go 1.17.13 reader](https://github.com/golang/go/blob/go1.17.13/src/cmd/go/internal/version/version.go#L212).

A universal (FAT) Mach-O needs `architecture` (`x86`, `x86_64`, `arm`, `arm64`,
`arm64e` or `arm64e.x1`; CLI `--architecture`). REA reads its own FAT table, without `lipo`,
rejects a table whose slices overlap, and validates the selected slice's range,
alignment and Mach-O header CPU against the table. The result keeps the
universal file as `artifact` (its SHA-256 and size), adds `selected_slice` with
the slice offset, length, raw CPU type/subtype and the FAT table digest, and
reports every source range as a file offset inside that slice. Without
`architecture`, or when the file has no slice of that CPU family, the request
fails on `architecture` and lists the slices present. A CPU family with one
slice is selected by its family name, so `arm64` also reads a lone `arm64e`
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

A damaged universal file is a target refusal, not a request to correct:
overlapping slices, a slice range outside the file, or a selected slice whose
header disagrees with its FAT entry return `unsupported_target` with
`details.format` `macho`, `details.failure_kind` `malformed` (`truncated`
when the selected slice ends inside its Mach-O header), and `details.path`
naming the universal file. A file that ends inside its FAT header or
architecture table was cut short rather than corrupted: `details.failure_kind` is
`truncated`, `details.available_bytes` is the file's size and
`details.required_bytes` is the length that header or table needs, so
acquire the complete file again. A CAFEBABE file whose architecture count
reads as a Java class-file version is not read as a truncated
universal file. A FAT form outside REA's coverage, such as an
alignment exponent above 52, is `unsupported_target` with `details.failure_kind`
`unsupported`. The same rules apply to `inspect_rust_binary`,
`inspect_dwarf_units` and `inspect_native_initializers`.

For ELF images without a named build-info section, discovery checks each
nonempty writable, non-executable load segment in program-header order. This
includes sectionless PIE images with metadata in a later data segment. Named
sections retain priority, and alignment, file mapping and record validation
remain required. When ELF section names are unreadable, limitations report that
coverage gap; the fallback search policy is unchanged.

A named ELF or Mach-O build-info section selects the record's discovery range.
For inline encoding, the following version and module strings may continue past
that section into its file-backed load mapping; their bytes are still checked
against the mapping and the existing aggregate string limit.

Historical moduleless Go binaries can store their empty module-string header in
declared zero-initialized virtual memory rather than file-backed bytes. The reader
recognizes this only when the complete optional module header lies in that memory
without a conflicting file mapping. Its module contents are empty and
`module_location` has zero bytes, anchored at the build-info field containing the
module-header pointer. Compiler strings and other unmapped pointers remain strict
file-backed reads.

`build_info: null` means no recognized record was found in the inspected image.
It does not prove that the binary is not Go. Stripping, old builds, deliberate
removal and obfuscation can limit metadata.

When `inspect-go-binary --json` returns `unsupported_target`, check
`details.failure_kind` and `details.format` before selecting another file.

- Plain text without a recognized image signature returns `unrecognized`
  with format `native-binary`.
- An ELF header with an invalid class byte returns `malformed` with format
  `elf`, even though the reason reads `unsupported ELF class`.
- A recognized Go build-info section that ends before its 32-byte header
  is complete returns `truncated`. Compare `details.available_bytes` with
  `details.required_bytes` and obtain a complete image.

Symlinks and nonregular files are rejected. The shared stable reader detects
replacement and observed in-place changes during acquisition. Missing files,
host permission denial, changed artifacts and cancellation retain distinct
errors. The selected file is never modified; this inspection creates no
temporary files, starts no subprocesses and accesses no network endpoint.

The existing default resource budgets are now explicit per-call controls:

| Parameter                      | Default     | What it admits                                                |
| ------------------------------ | ----------- | ------------------------------------------------------------- |
| `max_input_bytes`              | 2 GiB       | Complete stable input file                                    |
| `max_report_bytes`             | 8 MiB       | Complete normalized metadata representation                   |
| `max_build_info_bytes`         | 1 MiB       | Aggregate embedded string contents, excluding length prefixes |
| `max_header_search_bytes`      | 256 MiB     | Cumulative build-info search work                             |
| `max_string_literals`          | 2,000       | Returned inferred string rows                                 |
| `max_string_literal_bytes`     | 4,096 bytes | Each inferred string candidate                                |
| `max_string_bytes`             | 512 KiB     | Aggregate returned inferred text                              |
| `max_string_header_scan_bytes` | 64 MiB      | String-header and candidate-byte examination                  |
| `max_string_candidates`        | 100,000     | Distinct inferred candidates retained before projection       |

Every value is a positive safe integer. Input and string byte maxima follow the
runtime Buffer/string representation, with base64 expansion accounted for in
build-info admission; schemas advertise their exact maxima. CLI options use the same names with
hyphens, such as `--max-build-info-bytes 2097152`. Inferred-string controls
require `include_string_literals: true`. Omitted controls keep the defaults
and stay omitted in request Evidence. Error recovery names the exhausted
parameter and effective bytes; increase that parameter on the next call,
without restarting REA. The original complete artifact and its identity are
preserved. An unchanged retry cannot increase a deterministic allowance.

The shared native container reader separately bounds its ELF directory and
Mach-O load-command tables with `max_structure_bytes` (default 16 MiB); none of
the other Go controls changes that boundary. Inline strings must
also fit their actual mapped source range. Identical search spans with the same
virtual alignment are searched once; partially overlapping spans consume the
cumulative search budget. Oversized complete reports fail without partial
success and without allocating the full JSON serialization. MCP's separate
[response transport budget](../../reference/mcp-contracts.md) can still require
export or paging of successfully retained Evidence. These controls do not
establish operating-system memory or CPU isolation.

Embedded metadata is evidence of file content. It does not authenticate a
compiler, dependency, commit or supply chain, and it does not establish runtime
behavior. Use the [native workflow](native-investigation.md) for function
ranges, source mappings, type layouts, or decompiled code.

## Inspect compiler-declared function entries

```bash
rea inspect-go-binary ./application --functions --json
```

For MCP, pass `functions: true` to `inspect_go_binary`. This opt-in reads the
Go 1.20-layout `.gopclntab` in ELF64 little-endian amd64 executables of type
`ET_EXEC`, including stripped files with the required sections. The result
reports names, entry addresses, mapped file offsets, and byte ranges for their
source records. `functions.state: "complete"` describes coverage of the
examined table. `functions.state: "unavailable"` gives a reason when the table
is missing, malformed, or outside the supported layout. Build metadata can
still be available.

The table read uses `max_structure_bytes`. The function decoder has fixed
limits of 1 MiB for cumulative name scanning, 8 MiB for estimated entry
representation, and 4,194,304 mapping comparisons. If a fixed allowance stops
the request, run the same inspection without `--functions` for build metadata.

The report omits `functions` when the request omits the option. Older saved
Evidence stays readable. To page function entries, retain the result from a
function-enabled inspection and use its Evidence ID in a page request.

```json
{
  "name": "inspect_analysis_view",
  "arguments": {
    "source": {
      "kind": "retained-evidence",
      "evidence_id": "ev_<parent digest>"
    },
    "view": {
      "kind": "go",
      "collection": "functions",
      "offset": 0,
      "limit": 50
    }
  }
}
```

Follow `coverage.next_offset` to continue through the table.

## Real producer verification

`npm run verify:go:binary` exercises compiler-built fixtures through the public
CLI and MCP. It compares build metadata with Go's `debug/buildinfo` and checks
function entries and offsets on a stripped Linux amd64 executable against
`debug/gosym` and `debug/elf`. The lane requires a local Go compiler to build
fixtures. The public inspection reads the selected file without running it.

Reader architecture names remain verbatim in the report. Evidence subjects use
the recognized canonical family: `386` maps to `x86`, `amd64` to `x86_64`, and
`ppc` to `powerpc`. Unknown families such as `ppc64` remain unknown rather than
being inferred from a related spelling.
