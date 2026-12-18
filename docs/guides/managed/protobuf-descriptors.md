# Protobuf descriptors in .NET assemblies

Google.Protobuf's C# generator emits one `<File>Reflection` class per `.proto`
file. Its static constructor rebuilds the file's `FileDescriptorProto` from
base64 string literals:

```csharp
byte[] descriptorData = global::System.Convert.FromBase64String(
    string.Concat("Cg1ncmVldGVyLnByb3RvEgRkZW1v...", "..."));
```

Use `rea recover-protobuf-descriptors App.dll --json` or MCP
`recover_protobuf_descriptors` to recover those descriptors from a managed
assembly without loading or running it. For each static constructor, the
string literals the CIL loads are joined in order up to each call to
`System.Convert.FromBase64String`. The result is decoded and kept when it
parses as a `FileDescriptorProto`, byte for byte.

For each recovered file the report lists:

- the declaring `type` and `method_token`;
- `file`, `package`, `syntax` and the imported `dependencies`;
- top-level `message_types` and `enum_types`;
- `services` with each method's input and output types and streaming flags;
- its `bytes` and `sha256`.

When no descriptors are recovered, `descriptor_set` is `null`. Otherwise,
`descriptor_set.base64` encodes a `FileDescriptorSet` of all recovered files.

- files come dependencies first;
- well-known protobuf imports (`google/protobuf/*.proto`) are added from
  the descriptors protobuf-es bundles, marked `source: "well-known"`;
- imports that are neither recovered nor bundled are listed in
  `missing_dependencies`, and coverage is then `partial`.

Repeated file names keep the first descriptor and its original bytes.
Identical repeats do not lower coverage. Different decoded bytes make coverage
`partial` and add a limitation with the number of conflicting copies. Other
recovered files remain available in the descriptor set.

To decode gRPC or protobuf payloads in
[web network captures](../web/web-network-captures.md), save the set and use
its path as `protobuf.schema.descriptor_set_path`. Request complete delivery
because a summary omits the base64 data. Choose a new output path. This
example stops before writing if the set is missing or the file already exists.

```sh
rea recover-protobuf-descriptors /absolute/App.Client.dll --detail complete --json \
  | node --input-type=module -e '
    import { json } from "node:stream/consumers"
    import { writeFile } from "node:fs/promises"
    const report = await json(process.stdin)
    const data = report.normalized_result?.descriptor_set?.base64
    if (!data) throw new Error(report.message ?? "No descriptor set recovered")
    await writeFile(process.argv[1], data, { encoding: "base64", flag: "wx" })
  ' /absolute/app.pb
```

A `FromBase64String` site whose literals are not base64, or do not decode to a
`FileDescriptorProto`, is listed in `rejected`. Strings that an obfuscator
encrypts, or that are built at run time, are out of reach: such an assembly
reports no descriptors and a limitation. A static constructor that cannot be
decoded is counted, and coverage is then `partial`.

The per-call budgets are:

- `max_descriptor_bytes`: 64 MiB of decoded descriptors by default, up to
  256 MiB. A static constructor's literal characters count against it before
  they are joined.
- `max_descriptor_depth`: message nesting within one descriptor, 100 by
  default (protobuf-es's own default), up to 1,000. Every nested message also
  counts against `max_metadata_representation_bytes` before it is decoded.
- `max_snapshot_bytes` and `max_metadata_representation_bytes`, as for
  `inspect_managed_artifact`.

An exhausted budget fails without partial success and names the parameter to
raise.
