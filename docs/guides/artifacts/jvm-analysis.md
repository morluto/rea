# Export Java source with Vineflower

Use a local copy of Vineflower to reconstruct Java from a `.class`, JAR
or ZIP. REA never runs the input bytecode or generated source. A Java
reconstruction is an inference. Keep the original class bytes to check
what the compiler emitted, especially for Kotlin and Scala.

For **one exact class** in an archive, first extract the selected member.
Keep the archive digest, release, exact member path and member digest.
For example, `META-INF/versions/17/example/Worker.class` can differ from
`example/Worker.class`. Pass the extracted file to the decompiler.
An archive prefix can also select nested classes and other names with
the same prefix. For DEX, use the [Android workflow](../android/android-analysis.md).

The export requests Java syntax even for Kotlin classes. Vineflower can
render the same bytecode as Kotlin by default. Compare overloads, bridge
methods and generated members against the original class. A mixed archive
can also contain `.dex` entries. The manifest flags those entries as outside
the Java view. An archive with `.dex` entries and no direct `.class` entry
requires a different selection or the Android workflow.

## Check original debug metadata

Use `inspect-jvm-debug-metadata` in the CLI or `inspect_jvm_debug_metadata` in
MCP to check whether a class carries compiler-emitted line and local-variable
tables before attaching a debugger. The command works without Java or Vineflower.

```sh
rea inspect-jvm-debug-metadata /work/Example.class --json
rea inspect-jvm-debug-metadata /work/application.jar \
  --jar-class '{"internal_name":"example/Worker","java_release":17}' --json
```

In MCP, pass the same `path` and, for a JAR, the `jar_class` object. A Java
release selects the effective class according to the JAR manifest and stored
member names. The report carries both the archive digest and the selected
member's exact stored path, release, size, and digest. Release 8 identifies
the base member. JAR validation follows REA's shared ZIP reader and rejects
an incomplete directory or an ambiguous effective entry. The JAR directory
uses the [`artifact.member_count` setting](../../reference/limits-and-recovery.md#artifact-reader-admission).
On a running MCP session, raise the count with `update_analysis_settings`.
For the CLI, set `REA_ARTIFACT_MEMBER_COUNT` before retrying.

Use `method_name` and `descriptor` to select an overload. A line number table
can map one bytecode position to several lines. Local rows identify a slot and
a half-open bytecode range, so two variables can use the same slot. Follow
`next_method_offset` and each table's `next_row_offset` to continue. For a
table page, filter to its method and pass the next offset as `row_offset`.
If a table is missing its count or some declared rows, `coverage` stays
`partial` even when the last readable row has a null `next_row_offset`.
If `report_budget_exhausted` is true and a table returns no rows, retry its
current `row_offset` with an exact method name and descriptor,
`method_limit: 1`, and `row_limit: 1`.

`SourceFile` is the raw compiler declaration. It cannot identify a matching
source file on disk by itself. `source_debug_extension` includes the payload
digest and a page of its original bytes in hexadecimal. Pass its `next_offset`
as `extension_offset` for more bytes. Treat the payload as opaque.

## Configure the launcher

| Selection           | Value                                                                                                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Explicit executable | `REA_VINEFLOWER_COMMAND=/absolute/path/to/vineflower`                                                                                                 |
| PATH discovery      | An executable named `vineflower` on `PATH` (`vineflower.exe` on Windows)                                                                              |
| Java runtime        | Configured by the caller's launcher; Vineflower 1.12 requires Java 17+ ([upstream runtime requirement](https://github.com/Vineflower/vineflower#use)) |

- Set `REA_VINEFLOWER_COMMAND` to one trusted absolute executable path. Shell commands and JAR paths are invalid. An explicit choice takes precedence even if it fails. REA does not install Java or Vineflower.
- If using an upstream release JAR on macOS or Linux, create an executable launcher that forwards every argument. See [Vineflower usage](https://vineflower.org/usage/) for its native command line.

```sh
#!/bin/sh
exec "/absolute/path/to/jdk/bin/java" -jar "/absolute/path/to/vineflower.jar" "$@"
```

```sh
chmod +x /absolute/path/to/vineflower
export REA_VINEFLOWER_COMMAND=/absolute/path/to/vineflower
rea inspect-jvm-decompiler --json
```

To use the same launcher in your MCP client, run `npx rea-agents@latest setup`
with `REA_VINEFLOWER_COMMAND` set. You can ask your agent to run it.
Review the planned changes before approving them. Restart your client and
call `inspect_jvm_decompiler` to check the saved path and version.

If the CLI finds Vineflower but Qwen Code still reports an unavailable
launcher, check `mcpServers.rea.env.REA_VINEFLOWER_COMMAND` in Qwen's
`settings.json`. Unsetting the variable in your shell and running setup
again preserves the saved path. A successful setup can therefore leave
the client pointing to an executable that has moved.

To replace the path, run setup with the new absolute path. To return to
discovery on the client's `PATH`, pass an explicit empty value instead.
For example, preview the change in a POSIX shell:

```sh
REA_VINEFLOWER_COMMAND='' rea setup --client qwen_code --skill=false --dry-run
```

After review, replace `--dry-run` with `--yes` to apply the plan. Restart
the client and check `normalized_result.client.command_source` in
`inspect_jvm_decompiler`. Expect `path` for discovery or `environment`
for an explicit launcher.

## Public operations

| MCP tool                 | CLI command                                    | Result                                                                                              |
| ------------------------ | ---------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `inspect_jvm_decompiler` | `inspect-jvm-decompiler`                       | Resolved launcher, selection source, and observed version                                           |
| `decompile_jvm_artifact` | `decompile-jvm-artifact PATH OUTPUT_DIRECTORY` | Input and dependency identity, emitted Java sources, durable manifest, diagnostics, and limitations |

```sh
rea decompile-jvm-artifact /work/Example.class /work/example-sources --json
rea decompile-jvm-artifact /work/application.jar /work/application-sources \
  --classpath /work/lib/dependency.jar \
  --classpath /work/lib/another-dependency.jar \
  --class-prefix org/example/Feature --json
```

Equivalent MCP input:

```json
{
  "path": "/work/application.jar",
  "output_directory": "/work/application-sources",
  "classpath": ["/work/lib/dependency.jar", "/work/lib/another-dependency.jar"],
  "class_prefix": "org/example/Feature"
}
```

For a large export, add `--detail summary --evidence_output /work/export-evidence.json` to a fresh CLI request. The summary includes the manifest path and hash, source and dependency counts, the selected prefix, and the lengths of captured diagnostics. The Evidence bundle keeps every source and dependency hash and the captured diagnostic text. Choose a new bundle path outside the export directory.

In MCP, request `"detail": "summary"` with a session that retains Evidence. Read the full inventory with `inspect_analysis_view` using `normalized_result.parent_evidence_id` and the `evidence-json` view. Use `complete` when you need the entire report inline. An export writes files once. Read the retained result instead of repeating a request against an existing destination.

- Inputs and dependencies are absolute paths to regular local files.
- The output directory must be absolute and absent; its parent must already exist. Existing destinations are rejected without overwriting caller files.
- `classpath` supplies regular `.jar` or `.class` dependency files for type resolution only. REA snapshots each input and checks it again before publication. A missing selected file fails the request. Omitted libraries can change the source without producing a warning.
- `class_prefix` selects JVM member paths beginning with the supplied slash-separated prefix. Omit it to process the whole input. Use `org/example/Feature`, not a dotted Java class name.
- If distinct emitted names collide on the destination filesystem, such as `Foo.java` and `foo.java`, publication fails and removes its owned partial output. Select a filesystem that can preserve those names.
- No active native target or disassembler session is required.
- `binary_session` checks executable presence without launching Vineflower. `inspect_jvm_decompiler` remains discoverable when it is missing. Decompilation is marked unavailable with the selected-command diagnostic. Explicit inspection checks the actual version.

## Evidence and durable outputs

| Field                       | Meaning                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------- |
| `client`                    | Executable, `environment` or `path` selection, and engine version                     |
| `target`, `dependencies`    | Caller-selected paths, byte counts, and SHA-256 digests                               |
| `sources`                   | Absolute and relative paths, byte count and SHA-256 for each emitted Java file        |
| `manifest`                  | Durable JSON manifest path, byte count, and SHA-256                                   |
| `diagnostics`               | Provider stdout/stderr, exit code, and truncation status                              |
| `source_inventory_complete` | Completeness of the emitted-source inventory, not input-class or method coverage      |
| `source_confidence`         | `inferred` for the Java view. The export Evidence records the derived file inventory. |
| `compilation_status`        | `not_attempted`                                                                       |
| `runtime_equivalence`       | `unknown`                                                                             |

- Java files live under `OUTPUT_DIRECTORY/sources/`; `OUTPUT_DIRECTORY/manifest.json` contains the decompilation facts except its own digest descriptor. Both remain after the command or MCP session ends.
- MCP retains the complete Evidence in the session bundle; use `get_evidence_bundle` or `export_evidence_bundle` to preserve it separately.
- A successful process exit and source inventory do not establish that every input method was recovered. Keep provider diagnostics and limitations with the source.
- Scala bytecode can yield Java representations of compiler-generated structures. Original Scala syntax, types, implicit resolution, and build configuration are not recovered by this workflow.
- Recompilation and application behavior need their own requested, independently verified workflow.
- Inspect the manifest even when the process exits successfully. A selected prefix may emit no files. Follow diagnostics before assuming the selected class was absent.

## Limits and cleanup

The version probe has a fixed 20-second deadline. Decompilation has a fixed
10-minute execution deadline, including the probe. On macOS, preparing
the process ownership helper has an independent compiler deadline. Caller
cancellation also applies during preparation.

`producer_limits.diagnostic_bytes` bounds the stdout and stderr retained from the
decompilation command (4 MiB by default, at most 64 MiB). Output above it stops
the export and removes the uncommitted directory; `details.limit` names the
field, without a `required_value` because capture stops at the first excess.
Raise it on the next call, or use a quieter trusted launcher:

```bash
rea decompile-jvm-artifact /work/app.jar /work/app-sources \
  --producer-limits '{"diagnostic_bytes":16777216}'
```

The version probe keeps its own fixed 4 MiB allowance. Captured diagnostics also
count toward the metadata allowance, so a large raise can need a larger heap.
The metadata
allowance is 1/32 of the V8 heap at startup. The error reports the effective
byte limit. To raise it, start REA with a larger heap using
`NODE_OPTIONS=--max-old-space-size=<MiB>`.

REA retries failed cleanup before accepting more work from the provider.
If publication succeeded, keep the source files and manifest even when
cleanup reports an error. Check `details.partial_observation` first. If the
CLI cannot save a completed export during interruption or cleanup failure,
it returns the full observation there, even when it exceeds the inline
budget. Keep that record. Repeating the command with the same destination
will fail because the directory already exists. In MCP, use the Evidence
reference from the error to recover the publication record from the session
bundle.

See the [real provider checks](../../testing-lanes.md#jvm-source-export)
for the tested workflows and host requirements.
