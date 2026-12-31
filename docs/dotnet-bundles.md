# .NET single-file bundles

Use `rea inspect-artifact /absolute/path/host --json` to inventory an ordinary
.NET single-file host and `rea extract-artifact /absolute/path/host --json` to
materialize its members into a fresh output directory. For MCP inspection,
call `inspect_artifact` with the host's absolute `path`, or use a host
selected through `open_binary`. Open the host before calling
`extract_artifact`. Both operations work without a .NET installation.

For a compact inventory, add `detail: "summary"` to `inspect_artifact`.
Use the returned `parent_evidence_id` with `inspect_analysis_view`.
Inventory occurrence pages accept `logical_paths`, `occurrence_ids`, selected
`fields`, `offset`, and `limit`; node pages accept batches of `artifact_ids`
to retrieve expanded-byte digests. Include `format_metadata` and
`source_location` when member declarations and stored extents matter. Identity
fields survive projection, and the complete inspection Evidence stays retained.

REA detects the apphost marker and its preceding header offset from PE, ELF,
and thin Mach-O bytes, regardless of filename. An unbundled apphost's zero
offset remains an ordinary native artifact. Universal Mach-O slice inventory
keeps its existing behavior; bundled contents inside slices are not expanded.
When a native file has a recognized PyInstaller CArchive, apphost-marker
scanning stops before its payload. A .NET helper stored inside that archive
does not replace the outer container's format; an outer .NET host can still
contain a PyInstaller helper as a member.

## Supported layout

| Header | Producer generation                | Member encoding             |
| ------ | ---------------------------------- | --------------------------- |
| 1.0    | .NET Core 3.x                      | Uncompressed                |
| 2.0    | .NET 5                             | Uncompressed                |
| 6.0    | .NET 6 and later using this layout | Uncompressed or raw DEFLATE |

Versions, minor versions, and flags outside this set are refused explicitly;
they do not silently become an ordinary PE or a successful empty inventory.
Flags 0 and the v2+ compatibility flag 1 are admitted. Unknown file-type bytes
are retained with a limitation, rather than treated as executable authority.
Bytes after the end of the manifest, such as the Authenticode certificate
table of a signed Windows apphost, are not examined: members stay listed and
extractable, but coverage is `unknown` with a limitation naming the trailing
byte count and offset.
The bundler zero-fills the padding that aligns members. A nonzero byte between
the first stored member and the manifest that no manifest row declares also
makes coverage `unknown`; the limitation gives the nonzero byte count and the
first offset. Bytes before the first member belong to the host executable and
are not reported as a gap.
Encrypted/protected wrappers and recovering their payloads are outside this
reader's scope.

The host keeps its whole-file SHA-256. Each embedded file gets its expanded-byte
SHA-256, path, declared size, compressed size, and `format_metadata` declaration
(`major_version`, `minor_version`, `file_type`). Its `source_location` describes
the stored host extent, including the compressed length when applicable.
The root manifest's `root_format` is `dotnet-bundle`; the root content node
still records its native PE/ELF/Mach-O format. A file-type declaration or `.dll`
suffix does not establish a valid assembly. Inspect an extracted component
explicitly with the managed tools to establish PE/CLI facts.

### Compare a member across compressed and uncompressed hosts

Suppose two version 6 hosts contain the same `sample.dat`, consisting of
128 ASCII `A` bytes. Run `rea inspect-artifact host.exe --detail complete --json`
for each host. In the `inventory_artifact` substep, find the member by
`logical_path` and match its `artifact_id` to a node.

| Storage in this example | `source_location.length` | `compressed_size` | Node `size` |
| ----------------------- | ------------------------ | ----------------- | ----------- |
| Uncompressed            | 128                      | `null`            | 128         |
| Raw DEFLATE             | 6                        | 6                 | 128         |

The two host digests differ. The member nodes have the same SHA-256,
which also matches both files written by `extract-artifact`. To verify
the extracted member, use that node digest. Hashing just the six bytes
at the compressed member's source location checks the encoded stream.

### Diagnose a configuration location mismatch

If `inspect-artifact --json` reports that a configuration location
disagrees with the file table, check the manifest record before looking
at the JSON contents. In versions 2 and 6, a configuration offset and
size of zero together leave that location unspecified. Otherwise REA
requires an uncompressed member with the same offset, size and file
type (3 for dependencies, 4 for runtime configuration).

For example, suppose a version 6 bundle declares a dependencies location
at offset 1024 with size 2. Its only member is `App.deps.json` at that
offset, containing the two bytes `{}`.

| File type | Storage      | Inspection result |
| --------- | ------------ | ----------------- |
| 3         | Uncompressed | Member listed     |
| 1         | Uncompressed | `malformed`       |
| 3         | Raw DEFLATE  | `malformed`       |

The compressed member can still be inventoried when the header leaves
the dependencies location unspecified. The file name alone cannot
establish that the header points to a readable configuration.

## Admission and containment

Metadata is range-read in 64 KiB windows, or a larger window when an admitted
field requires it. Each read is bounded by the remaining file bytes and the
selected metadata allowance. Default policy budgets are 16 MiB of
manifest metadata, 100,000 files, 64 KiB per UTF-8 string, 512 MiB of stored or
expanded bytes per file, 256 path parts per member, 250,000 distinct in-memory
path-tree nodes, and 2 GiB of aggregate expanded bytes. The node budget counts
shared directory prefixes only once. These are REA
resource policies, not limits imposed by Microsoft's format. Marker scanning
streams 64 KiB chunks and reuses completed probe facts during extraction;
ordinary native files without a marker incur one extra
read pass before host hashing.

Both artifact tools accept `artifact_limits.dotnet_bundle` to select
`metadata_bytes`, `entry_count`, `string_bytes`, `member_bytes`,
`expanded_bytes`, `path_parts`, and `path_nodes` for the next operation. The
string allowance applies to every manifest string, including the bundle ID.
For example, retry a complete bundle whose manifest exceeds the default with
`{"artifact_limits":{"dotnet_bundle":{"metadata_bytes":33554432}}}`.
The CLI accepts the same selection through `--artifact-limits` JSON. Omitted
fields preserve defaults; errors name the exact selected control, effective
value and required minimum when known. No REA restart is needed. Summary
delivery and paging do not change producer admission, and larger reader
budgets do not raise MCP response or Node representation limits.

For a compressed member, compare `member_bytes` with both the stored and
expanded lengths. A small file can grow under raw DEFLATE. For example,
a v6 bundle containing only the five bytes of `hello` in `tiny.txt` can
report `declared_size: 5` and `compressed_size: 7`. The stored extent
occupies seven bytes in the host. A `member_bytes` allowance of five
therefore fails even though five bytes suffice for the aggregate
`expanded_bytes` allowance. For this example, use:

```sh
rea inspect-artifact ./host --artifact-limits '{"dotnet_bundle":{"member_bytes":7,"expanded_bytes":5}}' --json
```

If a host ends immediately after a valid entry count, the reader cannot
read the first byte of the bundle ID length. The error reports
`details.failure_kind: "truncated"` at the absolute host offset 12 bytes
past the manifest start, with `available_bytes: 0` and `required_bytes: 1`.
The reader needs one byte for this read alone. Later fields can require
more bytes. Obtain the complete host and retry without padding it.

If that byte is present but `metadata_bytes` is set to 12, the same read
returns `resource_constraint` instead. Raise the named allowance for a
complete host. The reported minimum of 13 bytes only covers this read.

Extraction hashes the whole host again through the same descriptor used to read
members and compares it with the inventory's root digest before creating an
output directory. This adds a full-host read pass to extraction, including when
the embedded members themselves are small.

Malformed/truncated headers, unsafe or conflicting paths, overlapping member
ranges, members crossing the manifest, contradictory configuration extents,
invalid UTF-8, corrupt/trailing compressed data, and incorrect expanded sizes
fail before output publication. Source descriptor/path identity is checked
during reading; extraction verifies the host digest and member bytes against
the inventory. Existing output roots are never overwritten. Cancellation and
failures release owned streams/descriptors through the shared extraction
rollback scope.

## Reproduce producer fixtures

The source-owned generator uses the installed .NET 8 SDK's **Microsoft
HostModel** producer to emit x64 v1, v2, plain v6, and compressed v6 bundles
for Windows, Linux, or macOS. It does not run generated hosts or download runtime packs. Supply an
SDK apphost template from
`packs/Microsoft.NETCore.App.Host.<rid>/<version>/runtimes/<rid>/native/apphost`
(`apphost.exe` on Windows). Pass `windows` (the default), `linux`, or `osx`
as the optional third generator argument to match that template.

```bash
dotnet build scripts/fixtures/dotnet-bundle/BundleFixture.csproj -c Release --configfile scripts/fixtures/dotnet-bundle/NuGet.Config -o /absolute/path/producer -p:BaseIntermediateOutputPath=/absolute/path/producer-obj/
dotnet /absolute/path/producer/BundleFixture.dll /absolute/path/apphost.exe /absolute/path/absent-bundles-directory
rea inspect-artifact /absolute/path/absent-bundles-directory/net8-compressed/Probe.exe --json
rea extract-artifact /absolute/path/absent-bundles-directory/net8-compressed/Probe.exe --json
```

The generator writes `oracle.json` beside each host. An independent C#
`BinaryReader`/`DeflateStream` pass records version, member types and stored
extents, then compares every expanded member digest with its source file.
Compare those records with inspection Evidence and the extracted bytes.
This verifies Microsoft's compression writer separately from synthetic parser
fixtures; it is not evidence that the bundled host executes on a target runtime.

Deterministic boundary coverage:

```bash
npm run test:focused -- tests/boundary/filesystem/dotnetBundleArtifacts.test.ts tests/boundary/providers/native/artifactProvider.containerRegions.test.ts
```

Layout references: Microsoft's [manifest writer](https://github.com/dotnet/runtime/blob/v8.0.22/src/installer/managed/Microsoft.NET.HostModel/Bundle/Manifest.cs),
[file entry writer](https://github.com/dotnet/runtime/blob/v8.0.22/src/installer/managed/Microsoft.NET.HostModel/Bundle/FileEntry.cs),
[apphost marker handling](https://github.com/dotnet/runtime/blob/v8.0.22/src/installer/managed/Microsoft.NET.HostModel/AppHost/HostWriter.cs),
and [compression producer](https://github.com/dotnet/runtime/blob/v8.0.22/src/installer/managed/Microsoft.NET.HostModel/Bundle/Bundler.cs).
