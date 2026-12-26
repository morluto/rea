# .NET resource sets

## Resources embedded in an assembly

A managed assembly keeps its embedded resources, including a WPF assembly's
`<Assembly>.g.resources`, in the CLI Resources directory. When the CLI header
declares that directory and the file carries no other package, such as a .NET
single-file bundle, `rea inspect-artifact App.exe --json` or MCP
`inspect_artifact` inventories the file as `dotnet-assembly`: each
ManifestResource row embedded in the directory is a member whose bytes follow
its 4-byte length prefix. Nothing is decoded. A PE without a CLI header, or one
whose CLI header declares no Resources directory, stays a `pe` root.

Each member records `resource_name`, its metadata `token`, `flags` and
`visibility`, and `declared_offset` within the directory. Root metadata counts
`resource_count` and `embedded_count`, records the directory's file range and
names each linked resource (one whose rows name another file or assembly) with
its implementation token; a linked resource's bytes are not in the module.
Resources that overrun the directory, names that are not safe paths and repeated
names are omitted and counted in the coverage limitations, and coverage is
then unknown. Managed inspection still leads the next probes; extraction
follows.

```sh
rea extract-artifact App.exe --output-root /absolute/output --json
rea inspect-artifact /absolute/output/App.g.resources --json
```

Reader admission uses `artifact_limits.dotnet_assembly`:

- `resource_count`: the ManifestResource rows; 100,000 by default and backed by
  the session's `artifact.member_count` unless the call selects it.
- `metadata_bytes`: 64 MiB of CLI metadata read to list the rows.
- `representation_bytes`: 64 MiB of decoded rows and names.
- `retained_name_bytes`: 16 MiB of listed names, counting a name again for
  every row that shares it.

A refusal names the field and, where it is known, the required value; retry
with that field raised. A row whose name cannot be read is skipped and counted,
and coverage is then unknown. Resource bytes are served from the file and are
not read into memory.

## Resource set files

Use `rea inspect-artifact Strings.resources --json` or MCP `inspect_artifact` to
inventory a `.resources` stream, the format `ResourceWriter` and `resgen`
produce and `ResourceManager` reads. Recognition uses the `0xBEEFCACE` magic; when the fixed ResourceManager fields
are available, it also requires a header version of at least 1 and a
non-negative header length. The file name does not matter. A file of two or
three bytes that matches the start of the magic is recognized and reports
`magic` as truncated; a file of four through eleven bytes that starts with the
complete magic is recognized and reports the missing ResourceManager header
field. WPF
assemblies embed their compiled XAML (BAML), images and other loose files in
one such set, conventionally named `<Assembly>.g.resources`.

Each named resource is a member. For a version 2 set, the reader selects
these byte ranges:

| Value                                  | Member bytes                   | Entry metadata                                  |
| -------------------------------------- | ------------------------------ | ----------------------------------------------- |
| `String`                               | The UTF-8 text                 | `value_kind: "string"`                          |
| `ByteArray`, `Stream`                  | The payload after its length   | `value_kind: "bytes"` or `"stream"`             |
| Fixed-size primitives                  | The stored little-endian bytes | `value_kind: "scalar"` and the decoded `value`  |
| `Null`                                 | Empty                          | `value_kind: "null"`                            |
| Serialized objects (type codes ≥ 0x40) | The serialized bytes           | `value_kind: "serialized"` and `user_type_name` |

Keep the inventory when extracting a set that contains empty values.
For example, suppose `Strings.resources` contains a `Null`, an empty
`String`, an empty `ByteArray` and an empty `Stream` under four distinct
names.

```sh
rea inspect-artifact Strings.resources --detail complete --json
rea extract-artifact Strings.resources --output-root /absolute/new-output --json
```

Extraction writes four zero-byte files. In the `inventory_artifact`
substep's `evidence.normalized_result.occurrences`, all four entries
share the same `artifact_id` and have `declared_size: 0`. Match each
name to its occurrence and read `format_metadata.value_kind` to recover
the distinction (`null`, `string`, `bytes` or `stream`). Grouping by
content digest alone loses it.

Decoded scalars keep JSON-safe forms: 64-bit integers, `Decimal` values and
`TimeSpan` ticks are decimal text; a `DateTime` is ISO 8601 text with its
100-nanosecond ticks and `date_time_kind`. `ToBinary` stores a `utc` or
`local` value as its UTC instant, so that text ends with `Z`; an
`unspecified` value has no instant and no suffix. Near the calendar boundaries,
a Local value's stored UTC instant can fall in year 0000 or 10000; year 10000
uses the expanded ISO spelling `+010000`. JSON cannot carry non-finite or negative-zero floating values, or a lone surrogate
`Char`, faithfully, so those `value`s are null; the member bytes keep the
stored value. Serialized objects are never deserialized: the entry names the
type from the set's type table and the bytes stay as stored.

### Check the set version before reading an extracted string

For a version 1 set, REA reports non-null values as `serialized`, even
when the type table names `System.String`. A type index of -1 denotes
null and yields an empty member.

For example, inspect a resource named `label` holding `abc`. The extracted
bytes differ because the version 1 member retains the string length.

| Set version | `value_kind` | `user_type_name` | Extracted bytes |
| ----------- | ------------ | ---------------- | --------------- |
| 1           | `serialized` | `System.String`  | `03 61 62 63`   |
| 2           | `string`     | `null`           | `61 62 63`      |

Check the entry metadata before passing the file to a UTF-8 reader. In
the first example, the leading `03` counts the three UTF-8 bytes.

Every entry records `resource_name` and `data_offset`. It also records
`name_hash_matches`: whether the stored hash agrees with ResourceReader's hash
of the name. The root metadata counts `name_hash_mismatches` and reports
`name_hashes_sorted`, because ResourceReader binary-searches that table and an
unsorted or mismatched table makes lookups by name fail. A newer
ResourceManager header version is skipped as the runtime does, leaving
`reader_type` and `resource_set_type` null.

Use `rea extract-artifact Strings.resources --output-root /absolute/output --json`
or MCP `extract_artifact` to write the members to files, for example each BAML
document as `views/mainwindow.baml`. Select individual resources by their
inventory occurrence IDs.

Resource names are logical paths. Names are flat keys, so `a` and `a/b` can
both exist: inventory lists both, and extraction refuses to write them
together; select one at a time. A name that is not a safe relative path,
such as one that is absolute or contains `..`, is omitted and counted in the
coverage limitations, as are names that are not well-formed UTF-16 and values
that overrun their data. Coverage is then unknown. Bytes in the data section
outside every resource value encoding also leave coverage unknown, with their
count and first offset reported when every name and value could be checked.
Bytes in the name section that belong to no listed name do the same when every
name record is well formed and points into the data section. A resource removed
from the hash table can leave its name there.
Malformed rows and reader-budget failures retain their own limitations.
ResourceReader may still read the values;
REA treats those extra bytes as unexplained. Header alignment is unchanged,
and serialized values retain their entire opaque payload through the next
value or end of file.

Reader admission uses `artifact_limits.dotnet_resources`: `resource_count`
(100,000 by default), `type_count` (4,096), `header_bytes` (16 MiB for the
headers, type table, hash and position tables and name section, which are
read before the data section) and `retained_name_bytes` (16 MiB of decoded
names, counting a name again for every table entry that shares it). The session setting `artifact.member_count`,
changed with `update_analysis_settings`, backs `resource_count` unless the call
explicitly selects it. A limit failure names the effective control and the
required value; a `retained_name_bytes` failure keeps the members read before
it. Retry with that field raised.

```sh
rea inspect-artifact App.g.resources --artifact-limits '{"dotnet_resources":{"resource_count":200000}}' --json
```

The layout follows the .NET runtime's
[ResourceReader](https://github.com/dotnet/runtime/blob/v9.0.0/src/libraries/System.Private.CoreLib/src/System/Resources/ResourceReader.cs)
and
[ResourceWriter](https://github.com/dotnet/runtime/blob/v9.0.0/src/libraries/System.Private.CoreLib/src/System/Resources/ResourceWriter.cs).
