# .NET resource sets

Use `rea inspect-artifact Strings.resources --json` or MCP `inspect_artifact` to
inventory a `.resources` stream, the format `ResourceWriter` and `resgen`
produce and `ResourceManager` reads. Recognition uses the `0xBEEFCACE` magic
and a usable ResourceManager header; the file name does not matter. WPF
assemblies embed their compiled XAML (BAML), images and other loose files in
one such set, conventionally named `<Assembly>.g.resources`.

Each named resource is a member, and its bytes are one stored range of the
set:

| Value                                  | Member bytes                   | Entry metadata                                  |
| -------------------------------------- | ------------------------------ | ----------------------------------------------- |
| `String`                               | The UTF-8 text                 | `value_kind: "string"`                          |
| `ByteArray`, `Stream`                  | The payload after its length   | `value_kind: "bytes"` or `"stream"`             |
| Fixed-size primitives                  | The stored little-endian bytes | `value_kind: "scalar"` and the decoded `value`  |
| `Null`                                 | Empty                          | `value_kind: "null"`                            |
| Serialized objects (type codes ≥ 0x40) | The serialized bytes           | `value_kind: "serialized"` and `user_type_name` |

Decoded scalars keep JSON-safe forms: 64-bit integers, `Decimal` values and
`TimeSpan` ticks are decimal text; a `DateTime` is ISO 8601 text with its
100-nanosecond ticks and `date_time_kind`. `ToBinary` stores a `utc` or
`local` value as its UTC instant, so that text ends with `Z`; an
`unspecified` value has no instant and no suffix. JSON
cannot carry non-finite or negative-zero floating values, or a lone surrogate
`Char`, faithfully, so those `value`s are null; the member bytes keep the
stored value. Serialized objects are never deserialized: the entry names the
type from the set's type table and the bytes stay as stored. A version 1 set
stores every value that way.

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
that overrun their data. Coverage is then unknown.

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
