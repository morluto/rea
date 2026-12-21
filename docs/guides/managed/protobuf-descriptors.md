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
parses as a `FileDescriptorProto`, byte for byte, and names a file. A
`FileDescriptorProto` with an empty `name` is decoded but not recovered.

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

## Delivery when detail is omitted

The [agent result budget](../../reference/limits-and-recovery.md#agent-result-budget)
controls automatic delivery on the CLI and on MCP sessions that retain Evidence
and offer `inspect_analysis_view`. The summary omits the `descriptor_set`
base64 data.

Follow `delivery.next` when present to page the complete record with
`inspect_analysis_view` kind `evidence-json` without rescanning. When the CLI
retains the record, `evidence_bundle.path` gives the bundle path. With
`--detail summary` the CLI requires
`--evidence_output /absolute/path/app.evidence.json` to save the complete
report at a path you choose. On MCP, explicit `detail: "summary"` needs a
server that retains Evidence.

To decode gRPC or protobuf payloads in
[web network captures](../web/web-network-captures.md), save the set and use
its path as `protobuf.schema.descriptor_set_path`. Choose a new output path.

Check `missing_dependencies` before exporting a schema for this workflow.
For example, if `greeter.proto` imports `google/protobuf/timestamp.proto`
and an unavailable `vendor/extra.proto`, recovery can return a nonempty
set containing the first two files. Capture decoding requires all imports.
Obtain a set that also includes `vendor/extra.proto` before using it for
schema interpretation.

Check `coverage.status` as well. Two assemblies can produce the same
`descriptor_set.sha256` with empty `missing_dependencies` and still
differ in coverage. For example, suppose two decode sites both declare
`same.proto`. Identical copies give `complete` coverage. If the second
copy changes a message name, recovery keeps the first copy and reports
`partial` coverage. Review `limitations` for conflicting copies before
choosing a schema for the capture.

This example requests `--detail complete` and stops before writing if the set
is absent, imports are missing, coverage is incomplete or the output file
already exists.

```sh
rea recover-protobuf-descriptors /absolute/App.Client.dll --detail complete --json \
  | node --input-type=module -e '
    import { json } from "node:stream/consumers"
    import { writeFile } from "node:fs/promises"
    const report = await json(process.stdin)
    const data = report.normalized_result?.descriptor_set?.base64
    if (!data) throw new Error(report.message ?? "No descriptor set recovered")
    const missing = report.normalized_result.missing_dependencies
    if (missing.length) throw new Error("Missing descriptor files for " + missing.join(", "))
    if (report.normalized_result.coverage.status !== "complete") {
      throw new Error("Review descriptor coverage and limitations before exporting")
    }
    await writeFile(process.argv[1], data, { encoding: "base64", flag: "wx" })
  ' /absolute/app.pb
```

A `FromBase64String` site whose literals are not base64, do not decode to a
`FileDescriptorProto`, or decode to one with an empty `name`, is listed in
`rejected`. Strings that an obfuscator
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
