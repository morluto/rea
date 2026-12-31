# CLI and Evidence

Use the CLI for a direct inspection or a script. It uses the same application
workflows and evidence contracts as REA's MCP server. Each invocation starts a
separate process. Use [batch](#run-several-calls-in-one-session) to share a
session within one invocation. Save results for use in a later process.
For a pinned, noninteractive workflow with retained reports, see
[static analysis in GitHub Actions](../ci-analysis.md).

## Run a command

After [installing REA](installation.md), run `rea COMMAND --help` for flags
and arguments. To run a command without a global installation, use the npm
package runner.

```bash
npx -y rea-agents@latest analyze-javascript-application /absolute/path/to/app --json
```

Use an extracted application directory or ASAR. Without `--provider` or
`--snapshot`, `rea analyze PATH` selects this workflow for ASARs and
directories outside recognized Apple bundle layouts. Use the explicit command
to inspect an Apple bundle as JavaScript. See
[JavaScript artifact reconstruction](../guides/javascript/javascript-artifact-reconstruction.md).

The default result budget can return a summary with a reference to complete
Evidence. To inspect a large result in several passes, save the complete
Evidence once and request views of it.

```bash
rea analyze-javascript-application /absolute/path/to/app --detail complete --json > app-evidence.json
rea inspect-analysis-view '{"source":{"kind":"evidence-file","path":"app-evidence.json"},"view":{"kind":"summary"}}'
```

The CLI resolves relative paths against the working directory. MCP uses
absolute paths. See [JavaScript application workflows](../guides/javascript/javascript-application-workflows.md)
for the available views.

For a request argument that accepts inline JSON or a file, use `./123` to
select a file whose name would parse as JSON. Pass `-` to read one UTF-8 JSON
document from stdin (up to 8 MiB, without a BOM). Use `./-` for a file literally
named `-`. File commands reject empty paths and NUL bytes. Use `.` to select
the working directory where supported.

Use the kebab-case flags in command help, such as `--max-rows`. Older
underscore spellings remain accepted where documented. For an option whose
help shows `<array>`, repeat the flag for each value. Most commands take the
next argument as the value even if it looks like a flag.
[`rea mcp add`](#output-and-exit-status) treats a following flag as a missing
value. For numeric options whose schema also accepts decimal strings, both
forms use the same range. Leading zeros are decimal.

Add `--timings` to emit one JSON timing record to stderr while keeping
stdout parseable. A command such as `analyze-javascript-application` can
also emit progress records to stderr.

```bash
rea analyze-javascript-application /absolute/path/to/app --json --timings > result.json 2> diagnostics.log
jq -R 'fromjson? | .rea_timings? // empty' diagnostics.log
```

`command_ms` measures dispatch and result delivery. Unmeasured stages are
omitted. Version-only reporting does not dispatch a command.

## Inspect independent artifacts from a manifest

Use `rea batch-artifacts` to inventory several local files or directories in one
run. Each item gets its own offline `inspect-artifact` inspection. REA does
not run the targets or open interactive providers.

Save a JSON object like this as `artifacts.json`.

```json
{
  "items": [
    { "id": "release", "path": "./release.zip" },
    { "id": "staging", "path": "./build" },
    {
      "id": "firmware",
      "path": "./flash.bin",
      "format": "esp-flash-image",
      "flash_offset": "0x0",
      "partition_table_offset": "0x8000"
    }
  ]
}
```

```bash
rea batch-artifacts artifacts.json --json > report.json
rea batch-artifacts - --concurrency 2 --format json < artifacts.json
```

The manifest accepts only `items`, an array. Every item requires a unique,
nonblank string `id` and a local `path`. Relative paths start at the command's
working directory. The only optional fields are

- `format` selects `esp-flash-image` or `esp8266-image`. Omit it for automatic detection.
- `flash_offset` and `partition_table_offset` are hexadecimal address strings
  such as `"0x1000"` for `esp-flash-image` only. The partition table address
  must be a multiple of `0x1000` and disables the table scan.
- `integrity_policy` defaults to `fail`. Evidence records the policy only when
  you supply it. Use `record-and-continue` to retain mismatches as untrusted
  observations.
- `artifact_limits` takes the same JSON object as `inspect-artifact --artifact-limits`,
  for example `{"expanded_bytes": 1048576}`. Omitted limits keep their defaults.

REA validates the whole manifest before inspecting anything. Invalid JSON,
unknown fields, duplicate IDs or malformed entries fail the command immediately.
`--concurrency` allows 1 to 8 simultaneous inspections and defaults to 4.

The JSON report contains `summary` with `total`, `succeeded` and `failed` counts,
and `items` in manifest order. Each item preserves its `id` and `path`.
A success has `status: "ok"` and inspection Evidence in `result`. A missing,
unsupported or unreadable artifact has `status: "error"` and a structured
`error`. REA finishes the other items and writes the full report before exiting
with a nonzero status if any failed. `{"items":[]}` succeeds with zero counts
and an empty result array.

REA saves each completed item in a temporary directory and checks that
there is enough disk space and memory to assemble the ordered report.
If low memory or a read error prevents REA from reading back staged records,
REA keeps the staging directory and lists recovery paths under
`details.diagnostics.retained_stage`. Check `unread_records` for files skipped
due to low memory and `unreadable_records` for files REA could not read or
parse. Remove the directory after recovering the records.
If the report is too large, split the manifest into smaller batches.
Lowering `--concurrency` reduces simultaneous inspections but leaves the
report size unchanged.

## Run several calls in one session

Use `rea batch` when several queries need the same open file or earlier Evidence.
A single inspection usually starts faster as a direct CLI command. Batch loads
the local tool registry once, then runs the calls in order. It opens no network
listener.

Save this array as `calls.json` to list unresolved questions and view the current
session.

```json
[
  { "id": "questions", "tool": "list_unknowns", "arguments": {} },
  { "id": "session", "tool": "binary_session", "arguments": {} }
]
```

```sh
rea batch calls.json
rea batch - --out results < calls.json
```

Use tool names and argument objects from the MCP contracts. The input is one
JSON array, including when `-` reads stdin. For more than 8 MiB, use a file.
Each ID must be a unique nonempty string or safe integer. The CLI checks the
list structure and destination names before starting the session. Individual
tools validate their own arguments when called.

- `--target PATH` adds an initial `open_binary` call with the reserved ID
  `batch-open`. Use `--provider ID` to choose a provider. Use `--snapshot PATH`
  to save the [analysis snapshot](#save-and-reuse-analysis-snapshots) before
  closing. Pick a new filename in an existing directory or in the directory
  created by `--out`. Use a different name from every call result.
- Stdout uses JSONL by default. `--jsonl` and `--format jsonl` make that choice
  explicit. Each line carries `id`, `tool`, `status` and `duration_ms`. A successful
  call includes its structured `result` once, plus any `_meta` and supplementary
  `content`. A tool failure preserves the tool response under `result`. A request
  failure carries `error`. Batch failures use `id: null` and `tool: "batch"`.
- `--out DIR` writes one `<id>.json` file per call and never overwrites a file.
  Use distinct portable filenames, even after ignoring case. Batch failures
  still go to stdout. Remove other output controls such as `--json` and
  `--filter-output`. To narrow the answer, select the appropriate arguments on
  each call.
- If you interrupt the batch with `SIGINT` or `SIGTERM`, check stderr for the
  cancellation record. REA stops writing to stdout, which may end with a
  partial line. Keep the complete records you already received.
- The first failed call stops the batch unless you pass `--continue`. Either
  way, a failure gives a nonzero exit status. `--timeout-ms N` limits each
  request. The CLI waits for its handler to finish cleanup before moving on.
  Check earlier records and any `published_path` before retrying a write.

## JSON Lines record output

Use `--format jsonl` to write a collection one record per line. This example
exports up to 32 observation identities and their provenance.

```bash
cat > observations-view.json <<'JSON'
{"source":{"kind":"evidence-file","path":"app-evidence.json"},"view":{"kind":"javascript-facts","property_keys":[],"offset":0,"limit":32}}
JSON
rea inspect-analysis-view observations-view.json --format jsonl > observations.jsonl
```

REA accepts a top-level array or a single `rows`, `items`, `records`, or
`occurrences` array in an object, under `page`, or inside Evidence's
`normalized_result`. If several collections exist, select one with a filter
such as `--filter-output normalized_result.rows`. Scalars, arbitrary nested
arrays, and columnar results are
refused with `invalid_request` (`invalid_input`) before writing rows.
Use `--format json` for a complete report or scalar.

For `compare-artifacts`, JSON Lines emits one record per change from
`normalized_result.changes`. Use `--filter-output 'normalized_result.changes[0,20]'`
to export the first 20 changes. The final metadata record preserves the
comparison summary and Evidence references, even when there are no changes.

A top-level array emits its elements in order, with no metadata. An object
collection ends with a metadata record, even if empty. Here is an abbreviated
record.

```json
{
  "$rea": "jsonl/v1",
  "type": "metadata",
  "records": {
    "path": ["normalized_result", "rows"],
    "emitted": 2,
    "source": 10,
    "filter": "normalized_result.rows[0,2]"
  },
  "context": { "evidence_id": "ev_…" }
}
```

`context` keeps the non-row fields, including Evidence provenance, limitations,
coverage and pagination. With `--full-output`, it also keeps the command
envelope. A row filter does not restore excluded collections or an unselected
`raw_result`. Keep the original Evidence for complete observations.
`records.emitted` and `records.source` count output rows and source rows.
Use coverage fields to assess how much of the target was analyzed.

Command and output-validation failures emit a `jsonl/v1` record of type
`error` with `ok: false` and the original diagnostic as `result`. Top-level
`$rea` is reserved and collisions are refused. A nonzero exit or a missing
metadata record for an object collection means the export may be incomplete.

`--token-count` estimates the emitted lines, including metadata. If one record
exceeds the runtime string limit, retry without token counting. Token windows
are unavailable in JSONL. REA streams output once analysis has completed.
Standalone version and MCP doctor diagnostics remain single JSON documents.

## Shell completion

Run `rea completions --help` for the supported shells. For Bash, load the
hook in your current shell.

```bash
eval "$(rea completions bash)"
```

For zsh, load the hook after `compinit`.

```zsh
autoload -Uz compinit
compinit
eval "$(rea completions zsh)"
```

If Tab does not complete REA commands in Bash, run `complete -p rea` and
`type -a rea`. The hook needs an executable on `PATH` or a Bash function
named `rea` that forwards its arguments. If you also use an alias, make sure
both launch the same version.

To keep completion in future shells, add the hook to your shell's startup
file. In Bash, `complete -r rea` removes the current registration. Use
`rea COMMAND --help` to confirm available options.

## Managed assemblies (.NET)

For a PE/CLI assembly, inspect its identity and supported deployment form.
Member inspection reads metadata and CIL without executing the assembly.

```bash
rea inspect-managed-artifact /absolute/path/Assembly.dll --json
rea inspect-managed-members /absolute/path/Assembly.dll --type Example.Parser --json
```

Use exact declaring type names. Repeat `--type` to select several types or
omit it for the whole assembly. See [selected member inspection](../guides/managed/managed-code-analysis.md#selected-member-inspection)
and [saved summary pages](../guides/managed/managed-code-analysis.md#cli-summary-and-saved-member-rows).

Compare distinct assemblies:

```bash
rea compare-managed-members /absolute/path/v1/Assembly.dll /absolute/path/v2/Assembly.dll --type Example.Parser --json
```

`--type`, `--max-snapshot-bytes` and `--max-metadata-representation-bytes`
apply to both operands. Repeating the same path selects the same Evidence
and is refused. A failure keeps completed operands in
`details.argument_observations` and any partial observation from the failing
stage in `details.partial_observation`.

Choose the [managed workflow](../guides/managed/managed-code-analysis.md#shipped-scope)
by the artifact's contents. For other tasks, see
[.NET resource sets](../guides/managed/dotnet-resources.md),
[WPF BAML](../guides/managed/baml.md),
[protobuf descriptors](../guides/managed/protobuf-descriptors.md),
[feature inventory](../guides/managed/feature-inventory.md) or
[IL2CPP metadata](../il2cpp-metadata.md).

## SQLite snapshots

For a local database snapshot, use `rea inspect-sqlite-database PATH --json`.
Add `--table NAME --row-limit 20` to read a bounded sample from an ordinary
table. This command does not require a native analysis provider. See
[SQLite database snapshots](../guides/data/sqlite-databases.md) for database/WAL identity,
source-file handling and row-value semantics.

## Inspect JVM members

Use a standalone class file, including one extracted from a JAR. These commands
read declarations and symbolic references without loading the class or installing a JDK.

```bash
rea inspect-jvm-members /absolute/path/Example.class --table methods --limit 8 --json
rea inspect-jvm-members /absolute/path/Example.class --table fields --json
rea inspect-jvm-members /absolute/path/Example.class --table interfaces --name java/lang/Runnable --json
rea inspect-jvm-members /absolute/path/Example.class --table class_constants --name '[Ljava/lang/String;' --json
rea inspect-jvm-members /absolute/path/Example.class --table references --owner java/io/InputStream --name read --json
rea inspect-jvm-members /absolute/path/Example.class --table methods --name read --descriptor '(I)V' --include-bytecode --json
```

Select `interfaces` to see which interfaces a class implements directly
or an interface extends directly. Omit `--name` to list them in declaration
order. REA does not load dependencies to find inherited types.

Use `class_constants` to find `CONSTANT_Class` entries by their stored
name, such as `java/lang/String` or `[Ljava/lang/String;`. A match alone
cannot establish a dependency.

A class can declare a field of that type even when the query returns no rows. Compile
`class Names { String[] names; }` with `javac --release 8 Names.java` and
compare these queries.

```bash
rea inspect-jvm-members Names.class --table class_constants --name '[Ljava/lang/String;' --json
rea inspect-jvm-members Names.class --table fields --descriptor '[Ljava/lang/String;' --json
```

The first finds no class constant. The second finds `names` because the
field descriptor points directly to a UTF-8 entry. Add a method returning
`String[].class` and recompile. The class literal gives the first query a
match too.

For fields, methods or references, use `--name` alone to find all overloads
or add `--descriptor` to select an exact signature. Filters are case-sensitive. Offsets
count matching rows. If `filter_coverage.unresolved` is nonzero,
omit the filters to examine rows with undecodable text. Each
row identifies the original entry by its zero-based table index, byte offset
and length in the class file. A null name or descriptor means its modified
UTF-8 could not be decoded. The constant-pool index remains available.

Select `references` to see which fields, methods and interface methods
appear in the constant pool. The owner is the class or interface named in
the reference. Use `--owner` with its exact internal name to select that
class or interface alone. Combine it with `--name` or `--descriptor` when
needed. REA does not load dependencies or establish whether code
uses the entry. Duplicate references keep their original pool indexes.

For an inherited method, the symbolic owner can differ from the class
that declares it. Suppose `Child` inherits `ping()` from `Base` and
`Caller` calls `c.ping()` on a parameter declared as `Child`.
If `--owner Base` returns no rows, look up the stored owner first.

```bash
rea inspect-jvm-members Caller.class --table references --name ping --json
rea inspect-jvm-members Caller.class --table references --name ping --owner Child --json
```

With `javac --release 8`, the first query shows `Child` in
`normalized_result.items[].owner`. The second selects that reference.

For methods, add `--include-bytecode` to inspect the original code array as
hex with its file offset, length and SHA-256. A native or abstract method
can have no `Code` attribute. If a body cannot be read, the declaration
and a reason remain available. Omit this flag for declarations alone.

The default page contains up to 32 entries. Pass the returned
`coverage.next_offset` as `--offset` until it is null. A page can end before
the requested limit when the next row would exceed the byte budget.
These are bytecode declarations. They do not reconstruct Java source.

To compare one overload with a decompiler's output, see
[Reconstruct source for one JVM class](../guides/artifacts/jvm-selected-class.md).

## Native analysis

Inspect embedded Go build metadata without installing Go or configuring a
disassembler:

```bash
rea inspect-go-binary /absolute/path/to/program --json
```

The shared CLI/MCP workflow reports compiler version, modules, replacements,
build settings, original bytes and SHA-256. See [Go binaries](../guides/native/go-binaries.md)
for supported containers and absent or malformed metadata.

To export Go or Rust dependency Evidence as an SBOM, follow the
[CycloneDX export example](../guides/native/cyclonedx-view.md).

For targeted file diagnostics and metadata, choose a
[native binary guide](../README.md#native-binaries). For a container or archive,
see [Artifact and archive inspection](#artifact-and-archive-inspection).

Complete `rea decompile --json` Evidence can be saved and inspected through
`inspect-analysis-view` with an inline source and
`view: {kind: "native", facet: "pseudocode", offset: 0, limit: 20000}`.
The projection reads that saved observation without starting a provider;
offsets/limits count UTF-16 code units. A summary view preserves the original
selector and distinguishes null from empty text. The MCP tool additionally
supports `detail: "summary"` on its first call to retain the complete source
without returning the body inline; see [native investigation](../guides/native/native-investigation.md).

Configure [Ghidra](installation.md#ghidra), [Hopper](installation.md#hopper), the
[IDA adapter](../providers/ida-provider.md), [Binary Ninja](../providers/binary-ninja.md),
or [Kuna](../kuna-provider.md) before analyzing a
native target. Substitute
your target, search text, and function name or address in these examples:

```bash
rea analyze /absolute/path/to/program --provider ghidra --json
rea search /absolute/path/to/program "search" --provider ghidra --json
rea function /absolute/path/to/program main --provider ghidra --json
rea decompile /absolute/path/to/program 0x1000 --provider ghidra --json
rea xrefs /absolute/path/to/program 0x1000 --provider ghidra --json
rea trace /absolute/path/to/program "search" --provider ghidra --json
```

`analyze` and `inspect` share the native overview workflow. `function` returns
a function dossier; `decompile` returns pseudocode. For assembly instructions
alone, use `rea instructions`. A macOS `.app` bundle can be supplied directly.

A complete dossier can reach several megabytes of value-flow and references.
`rea function ... --detail summary --evidence_output /absolute/path/dossier.json` returns the
compact summary and saves the complete dossier as an Evidence bundle, never
overwriting an existing file. Page that bundle with `inspect-analysis-view` and
the JSON reply's `summary.normalized_result.parent_evidence_id` when the bundle holds several records:
`{"source": {"kind": "evidence-file", "path": "/absolute/path/dossier.json", "evidence_id": "ev_…"}, "view": {"kind": "native", "facet": "pseudocode", "offset": 0, "limit": 4096}}`.
MCP `analyze_function` defaults to the same summary and retains the complete
dossier in the session for `inspect_analysis_view`.

Run `rea --help` or a command's `--help` for arguments and output options.
The [generated catalog](../reference/mcp-contracts.md#generated-catalog) lists all CLI commands and MCP
tools. Provider-specific target support is described in the
[native guide](../guides/native/native-investigation.md), [DOS guide](../providers/ghidra-dos.md),
[raw binary guide](../providers/raw-binary.md), [GameCube DOL guide](../ghidra-dol.md), and
[Windows Ghidra guide](../providers/windows-ghidra-p0.md).

## Artifact and archive inspection

Use `inspect-artifact` to list stored members without extracting them. Use
`extract-artifact` when you need the stored bytes for a subsequent tool.

```sh
rea inspect-artifact ./app.jar --detail summary --evidence_output inventory.json --json
rea extract-artifact ./app.jar --output-root /absolute/new-directory --json
```

Supply a new output directory when you set `--output-root`. See the
[package and metadata guides](../README.md#packages-and-metadata) and the
[firmware guides](../README.md#firmware) for format-specific inputs, limitations,
and member selection. If you only need one member, select its occurrence ID
instead of extracting the whole archive.

### JAR, WAR, and EAR archives

List the stored entries in a JAR, WAR or EAR without starting Java:

```sh
rea inspect-artifact ./app.war --json
```

Use `extract-artifact` to retrieve an embedded JAR for separate inspection.
The ZIP inventory lists stored paths, including `META-INF/versions/` paths in
multi-release JARs.

JAR inventory reports the manifest's multi-release declaration when the
manifest is readable and the ZIP directory is complete. Duplicate manifest
names, malformed attributes and unreadable manifests keep the effective
declaration unknown. If the manifest exceeds 16,000,000 bytes, extract the
selected entry with `extract-artifact` for separate examination. Inventory
always reports stored class paths.

If the JAR manifest fails its CRC32 check, inspection stops by default.
Use `--integrity-policy record-and-continue` to inspect or extract intact
entries by occurrence ID. REA marks the manifest unreadable, leaves its
multi-release declaration unknown and refuses to extract the damaged entry.

To inspect one class, select the occurrence ID for its exact stored path and
pass it to `extract-artifact --occurrence-id`. A base class and an entry under
`META-INF/versions/` have separate occurrence IDs. Use `inspect-artifact` on the
extracted class file. Ask your agent to do this when the inventory has several
versions or a nested archive.

To choose the class entry for a Java release, give the internal class name,
such as `app/Main`, and the Java release:

```sh
rea extract-artifact ./app.jar --jar-class '{"internal_name":"app/Main","java_release":17}' --json
```

To get several classes for the same release in one pass, supply their exact
names together. If any name cannot be resolved, no files are written.

```sh
rea extract-artifact ./app.jar --jar-class '{"internal_name":["app/Main","app/Main$Options"],"java_release":17}' --json
```

Read `normalized_result.artifacts[].relative_path` before pairing the files
with the requested classes. REA selects each class independently and lists
the results in path order. For example, suppose a multi-release JAR has
both base classes and only `Main` has a Java 17 override.

| Requested release | First result                          | Second result            |
| ----------------- | ------------------------------------- | ------------------------ |
| 8                 | `app/Main$Options.class`              | `app/Main.class`         |
| 17                | `META-INF/versions/17/app/Main.class` | `app/Main$Options.class` |

The same request order can put `Main` at different array indexes. Use
each returned file path with `inspect-artifact`. The selector checks the
manifest before choosing a versioned entry and refuses ambiguous results.
Java looks up the stored UTF-8 name. If a ZIP Unicode Path field or legacy
encoding changes the displayed path, JAR inventory preserves the lookup name in
`format_metadata.stored_name`. A null name means the stored bytes are invalid
UTF-8. An unreadable winning entry never falls back to an older version.
`compare-artifacts` compares the stored names of JAR members as metadata,
even when the displayed paths and content hashes agree.

`inspect-artifact` and `extract-artifact` also read ZIP members compressed with
Zstandard (standard method 93). They retain the shared ZIP CRC, declared-size,
overlap and archive expansion checks. The native streaming decoder keeps the
existing 128 MiB Zstandard window cap; frames requiring a larger window are
reported as a resource limit (`reason: limit`, `boundary: memory`), rather than
as archive corruption. The cap cannot be raised at runtime: recompress with a
window of at most 128 MiB, or decompress externally before retrying.
Deprecated method 20 and other unregistered ZIP codecs remain unsupported.

Complete ZIP inventory coverage does not guarantee that every member can
be extracted. For example, in an archive with a Deflate member and a bzip2
member (method 12), the inventory lists both. The bzip2 occurrence has
`hash_status: "unavailable"` and a limitation naming the method. Extracting
the whole archive fails with `details.reason: "unavailable"`.

To recover the readable file, find its `occurrence_id` in the
`inventory_artifact` substep of `inspect-artifact --detail complete --json`.
Pass that ID to `extract-artifact` with `--occurrence-id` and select a new
`--output-root`. Changing `--integrity-policy` cannot supply a missing decoder.

Extraction verifies each written file before publishing the output. REA syncs
the file, reopens it, and checks its size and SHA-256 against the bytes it wrote.
Each file adds filesystem work, so archives with many small files can take
longer to extract even when their total size is modest. If you only need the
archive inventory, run `rea inspect-artifact PATH --json` to get it without
writing an extracted tree.

## Choose a provider

List the available providers and their supported operations:

```bash
rea providers --json
rea capabilities --json
```

These commands describe binary-session providers and auxiliary capabilities.
For the complete MCP surface, use the connected server's tool list and the
session's advertised availability; individual guides describe prerequisites.

With automatic selection, REA uses the single available provider that supports
the target. When several providers support it, select one explicitly:

```bash
rea analyze /absolute/path/to/program --provider hopper
```

Set `REA_ANALYSIS_PROVIDER` for a standing preference. An explicit `--provider`
overrides it. In MCP, pass `provider_id` to `open_binary`:

```json
{
  "path": "/absolute/path/to/program",
  "provider_id": "hopper"
}
```

The selected provider remains bound to the session until an explicit switch
or close. Provider failures are returned with their original reason. For an
`ambiguous` selection error, choose from `details.candidate_ids`; for
`provider_unavailable`, follow `message`, `remediation.action`, and the original
reasons in `details.rejections`. Each rejection names its `origin`: `availability`
entries describe local readiness failures, including missing configuration or an
invalid existing registration; they do not establish target support. `target`
entries record a refused kind, format, architecture, or role. An availability-only
message describes the recorded rejections without claiming that every provider
is unconfigured or that target support is known.
When no engine was named and none is ready, `remediation.action` holds the setup
steps for each engine, so its rejection does not repeat them. An engine nobody
has configured also leaves out `diagnostics`, and `details.omitted_fields` says
so. To see them, call `binary_session` with `detail` set to `complete`, or run
`rea doctor --json`.
For Hopper, Ghidra, IDA, Binary Ninja, JADX, and Kuna, run
`rea doctor --provider ID --json` to diagnose the selected engine.
Use `rea doctor --provider desktop_build` to check the desktop application build
host. Other adapters, such as `pwntools-elf`, report their configuration
requirements directly and are not accepted by `doctor --provider`. See
[task readiness](installation.md#check-readiness-for-your-task) and
[provider selection](../reference/mcp-contracts.md#identity-and-discovery).

The session reports work still in progress through `analysis_activity`.
A client timeout can end its wait while the provider continues analyzing.
`cleanup_incomplete` identifies resources whose shutdown or removal could not
be verified. See [MCP contracts](../reference/mcp-contracts.md) for session lifecycle and
[Ghidra first-query deadlines](../reference/mcp-contracts.md#ghidra-first-query-deadlines-and-recovery)
for import, client timeouts and recovery.

One-shot binary analysis validates the selected operation's input before creating
a provider session, opening the target, or replaying a snapshot. Invalid selectors
and option combinations report their input errors before target or provider
availability errors. An already-cancelled request keeps its cancellation reason.
Caller-selected paths and request parameters remain separate from parsed execution
arguments in Evidence.

A one-shot command attempts provider-session and runtime cleanup before reporting
a failure. If cleanup remains incomplete, inspect the reported resources and
follow the error's remediation. [Same-session cleanup retry](../reference/mcp-contracts.md#retained-cleanup-retry),
reuse and `update_analysis_settings` apply to a live MCP connection.
For one-shot commands, `details.limit` reports `scope: "rea-invocation"` and
`applies_at: "next_invocation"`; set the named `environment` (or the per-call
`parameter`) for a new invocation and rerun. For example, a Ghidra decompile
deadline names `REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS`.

`rea debug-with-gdb` and `rea debug-with-rizin` hold their debugger only for the
command's own process. GDB's optional `--executable ./program` hashes and loads
that initial file before running the caller's console command, without starting
the inferior automatically. The Evidence target retains this initial file
selection; later console loads do not rebind it. Without the option, the session
target remains unknown. `--inferior-tty` still selects the durable output terminal.

If cleanup cannot confirm the debugger stopped, they print
`cleanup_incomplete` and exit nonzero without stopping it. `remediation.action`
names the process, as does `retained_debugger_pids` in `details.diagnostics`, or
in `details.diagnostics.cleanup_error.details.diagnostics` when the command also
failed or was interrupted. Exiting closes the debugger's command and output pipes.
REA does not establish what the debugger or its target does next, so check that
process. An MCP server that shuts down likewise exits with status 1 instead of
waiting on a debugger it could not stop. It names the process on stderr and as
`retained_debugger_pids` in its error log.

If one-shot analysis fails and closing its session also fails, the original
error details remain inline and `details.cleanup_error` describes the later
close failure. Each diagnostic retains its own reported resources; the later
failure does not establish whether an earlier resource was released. Captured
output and partial observations remain in the original details.

## Save and reuse analysis snapshots

A snapshot retains successful analysis results for later queries. REA reuses
an exact result when the target bytes, operation, parameters, provider and
settings match. Mutations and cursor-dependent calls are excluded from the
cache. Snapshot files are local and use owner-only permissions.

Malformed snapshot headers or entries remain integrity failures. The diagnostic
keeps the first schema issue's location and message, plus the number of further
issues, rather than replacing it with a constant validation reason. File-selection
and JSON-syntax failures remain distinct; internal exception objects and stacks
are not serialized into the public error.

A binary CLI replay reports the current invocation's selected path while leaving
the saved Evidence and snapshot query unchanged. See
[caller-selected paths](../reference/mcp-contracts.md#caller-selected-paths)
for primary and auxiliary path fields and their relation to Evidence identity.

Importing an Evidence bundle refreshes retained request and subject display metadata.
It preserves cached analysis results, including observations for other targets.
Snapshot bindings that use a replaced record retain its updated display path.

Dispatching a provider metadata write invalidates the active session's snapshot cache,
even if its reply fails: the provider may already have applied the write.
Close and reopen the target before importing or saving another snapshot.

Saved snapshots include only cache entries whose subject identifies the selected
target. Unbound observations and observations of child artifacts remain available
in the open session and its Evidence bundle; they are excluded from the target's
saved replay entries without changing their subjects.
The snapshot also retains available Evidence linked by selected records, including
transitive sources with an unbound or different subject. Those sources are not
replay entries for the selected target. Unrelated records remain excluded.

Snapshots retain eligible target-scoped question histories in full, including
mutation Evidence recorded while another target was active. Observations and
related questions must still belong to the saved target. If those dependencies
cannot be retained, the entire history is excluded instead of reverting the
question to an earlier revision or disposition.

```bash
rea analyze /absolute/path/to/program --provider ghidra --snapshot /absolute/path/to/analysis/program.json
# Repeat the same query to reuse its saved result.
rea analyze /absolute/path/to/program --provider ghidra --snapshot /absolute/path/to/analysis/program.json
```

An exact CLI cache hit is normally read before starting a provider process.
It returns the saved Evidence record itself, with the same `evidence_id` as the
record in the snapshot's `evidence_bundle`.
With Ghidra, every one-shot read-only query (for example `decompile`, `search`,
`xrefs` and `procedure-references`) is retained for its
single selected Program, even without an explicit document selector. Old
snapshots that contain only the Evidence need one new query to add that replay
entry. This does not retain every body from `decompile-all` or make a persistent
session's implicit document replayable. `xrefs` with a symbol name resolves the
name through the provider first, so pass the address to replay without starting
it.

A provider that declares its results live, such as Hopper, IDA and Kuna, is
observed again on every call. With `--snapshot`, such a result carries the
limitation `Not saved for snapshot replay: <provider> declares this result
live ...`; the snapshot still records its Evidence.
On Windows, Ghidra first admits the selected source through its native snapshot
owner, so replay can start that provider.
In MCP, `open_binary` accepts `snapshot_path` to import a snapshot atomically
for its matching target; an MCP provider may still start before returning a
cached result. `close_binary` accepts `snapshot_path` and optional
`overwrite: true` to save before releasing provider resources. A failed save
leaves the session open so the caller can resolve the output failure.
Snapshot and Evidence bundle writes never replace the open target, even with
`overwrite: true`: `close_binary`, `reset_investigation` and
`export_evidence_bundle` refuse that destination and ask for another one.

When a validated snapshot does not match the selected binding, the error's
`details.binding_mismatch` reports confirmed target identities, provider
identities, or profile digests that differ. `snapshot` is the saved value and
`selected` is the requested value. Multiple differences can be reported. A
`profile_comparison: "not_compared"` means the profile was not available at
that boundary; it does not establish a match. A profileless snapshot can report
`workflow_scope: "incompatible"` even when its target and profile match.
Choose a matching target, provider, and profile, or analyze without the snapshot
and save a new one for the intended binding.

For a profile mismatch, the saved snapshot contains
`binding.analysis_profile.parameters`. If `binary_session` reports an active
profile whose digest matches `binding_mismatch.profile_digest.selected`, its
`analysis_provider_binding.analysis_profile.parameters` can be compared with
those saved parameters. A rejected switch leaves the previous session active,
so its profile may be different from the attempted selection; check the digest
before using it for this comparison. A configuration difference does not by
itself establish why analysis results differ.

If no target is open and you intend to inspect the selected binding, open that
target without the snapshot, then check its profile digest in `binary_session`
before comparing parameters. This may start the selected provider; the saved
snapshot remains a separate file.

If a selected snapshot's file descriptor cannot close, `open_binary` reports
`cleanup_incomplete`. `binary_session` reports `cleanup_pending` even when no
target opened. Retry `close_binary` to release the retained descriptor before
opening another target.

If a snapshot switch fails after the previous target was retired, restoration
keeps that target's analysis commitments with the replacement client. This
includes the native dispatch workflow profile on a profileless route, so its
existing snapshot and fresh observations retain the same provenance.

For native dispatch, the snapshot binding retains the reader profile; workflow
Evidence and `workflow_entries` retain the composed profile, which commits that
reader and the workflow's analysis caveats. Restoration preserves both profiles.

The MCP save receipt reports `primitive_entries`, `workflow_entries`, and
`evidence_records` separately. Zero primitive bindings can still accompany retained workflow
results and Evidence. These are cached observations, not a saved provider
database: only eligible exact queries can reuse a result, and new or live
queries can still require provider startup. The CLI uses the same snapshot
format and preserves these records when loading and updating it.
When an MCP session replays a provider observation, its delivered Evidence identifies
the original observation through `evidence_links` and reports that the
provider was not rerun. The original and its available source records remain
in the investigation bundle.

### Use snapshot Evidence in file-based workflows

Open the matching target with the saved provider and analysis profile, supplying
the snapshot as `snapshot_path` to `open_binary`. Then call
`export_evidence_bundle` in that MCP session. Use the resulting standalone
Evidence bundle with file-based comparison or inspection. When a reader
recognizes a snapshot in an Evidence file slot, its diagnostic identifies
the observed artifact kind. Restoring the snapshot validates its contents and
checks its binding to the target, provider and profile.

## Import, export and compare Evidence

`export_evidence_bundle` saves the whole investigation. If you share work
with an older reader, **save a separate bundle before adding target
selections that reader cannot open**. The CLI command `evidence-export`
preserves the entire input bundle. Neither export can split an investigation
or convert it for an older reader.

An older reader can report `evidence_integrity_mismatch` for an intact
bundle even when both readers use Evidence format 2. If the error points to
a record's subject or an artifact's format or architecture, keep the original
and check it with a reader that supports every target and selection. If
validation still fails, request an unmodified copy.

Evidence `provider` identifies the producer of the observation. Optional
`provider_selection` records the captured selection of a fresh Hopper, Ghidra,
IDA, or Kuna execution, including candidate availability, target support, and
rejection codes. The execution must match the selected native provider and its
known profile facts. Unknown version or profile facts remain unknown.

Generic retention, imports, and snapshot replay preserve supplied metadata,
including its absence; opening another provider does not rewrite history.
Artifact, browser, managed, and capture output does not acquire native selection
metadata. REA-derived summaries and views cite their attributed native sources
without claiming to be native observations themselves.

Selection metadata on an Evidence envelope does not change its `evidence_id`.
A nested Evidence value remains the exact input captured by its parent: later
admission metadata on the separately retained source does not rewrite that
embedded value or the parent's commitment.

Evidence records retain artifact identity, source locations, observations,
inferences and unresolved findings. Validate an existing bundle, export its
canonical form, or compare two supplied bundles:

```bash
rea evidence-import /absolute/path/to/evidence/bundle.json
rea evidence-export /absolute/path/to/evidence/bundle.json /absolute/path/to/evidence/canonical.json
rea compare /absolute/path/to/evidence/left.json /absolute/path/to/evidence/right.json
rea compare left.json right.json --record-pairs '[{"left_evidence_id":"ev_<left-sha256>","right_evidence_id":"ev_<right-sha256>"}]' --json
```

`rea compare` is the CLI form of the MCP `compare_bundles` tool.

`rea evidence-import` performs process-local bundle authentication and
validation, reporting record and Unknown-revision counts. `unknowns_added`
counts revisions, not distinct Unknown IDs. It does not retain records in a
separate or background MCP server process. To retain records across calls in an
active MCP session, use the MCP tool `import_evidence_bundle` in that session.

Run `rea evidence-import /absolute/path/to/analysis.json --snapshot` to validate
an analysis snapshot and count its historical records. To retain that history,
call `import_evidence_bundle` with the same `path` and `snapshot: true` in an MCP
session. Both commands validate the whole snapshot. You can recover its history
without the target file or original provider.

For CLI imports, pass the file written by `--evidence_output`. Redirecting
the command's JSON to a file saves a different document. For example,
use a small build directory and a fresh bundle path.

```bash
rea inspect-artifact ./build --detail summary --evidence_output bundle.json --json > summary.json
rea evidence-import bundle.json --json
```

Here `summary.json` contains the summary and a receipt. Its
`evidence_bundle.path` identifies the file to import. Using the summary
itself can produce `evidence_integrity_mismatch` even with a freshly
generated bundle. Redirecting `--detail complete --json` instead saves
one Evidence record, which `evidence-import` rejects with `invalid_request`.
Check which file you supplied before recreating the analysis.

`rea compare` compares records by Evidence identity and explicit pairs. It does
not read artifact contents: the inventories of two builds are unresolved
records, or one opaque change when you pair them. Use `compare-artifacts`,
described at the end of this section, to compare their contents.

If a selected file looks like an analysis snapshot, comparison reports the
wrong artifact kind. Follow the [snapshot Evidence workflow](#use-snapshot-evidence-in-file-based-workflows)
to export its Evidence for comparison.

`--record-pairs` accepts an inline JSON array or the path to a local JSON
file containing that array, matching MCP `compare_bundles.record_pairs`. For a
file, use `rea compare left.json right.json --record-pairs pairs.json --json`.
Pair IDs must exist on their named sides and be one-to-one. Without pairs,
one-sided membership remains unknown; REA does not infer correspondence from
position or display names.

Exports preserve an existing destination unless `--overwrite` is explicit.

To discover records in a saved bundle without returning their payloads, page
its metadata with `inspect-evidence-bundle`:

```bash
rea inspect-evidence-bundle '{"path":"/absolute/path/to/evidence/bundle.json","detail":"summary","filters":{"operation":"analyze_function"},"offset":0,"limit":64}' --json
```

For paging defaults, continuation, ordering and counts, see the
[retained Evidence discovery contract](../reference/mcp-contracts.md#tool-results).
Use a discovered `evidence_id` with `detail: "records"` to read that complete
record, or with `inspect-analysis-view` for a supported projection. The command
still reads and authenticates the complete selected bundle before producing the
metadata page.

Atomic Evidence output stages on the selected destination's filesystem. If the
OS pathname ceiling prevents its internal staging name, REA retries in a shorter
ancestor on that same filesystem and removes the unused stage. Existing output
protection still applies. A genuine pathname refusal uses `resource_constraint`
with `details.reason: path-limit` and `boundary: filesystem-path`.

MCP [retained Evidence references](../reference/mcp-contracts.md#retained-application-evidence-inputs)
belong to one connection. Separate CLI calls can consume full saved records or
resolve exact retained IDs from an explicitly selected local bundle.
The [JavaScript module trace example](../guides/javascript/javascript-application-workflows.md#cli-and-verification)
shows how to pass the complete graph's ID from one command to the next.

Inline records and references may be mixed in the request's declared source
fields, including arrays and nested inputs. The bundle is read and authenticated
once for that command; no target is reopened, no producer is rerun, and no
record is selected by file order. Source identity, provenance, coverage and
partial or unknown facts agree with the complete inline form. When starting
from summary or inspection Evidence, select its
`normalized_result.parent_evidence_id` for a workflow requiring complete source
facts. Omit `--evidence-bundle` when all sources are inline.

The JSON workflow commands supporting this option are:

- `trace-application-feature`, `trace-javascript-semantics`,
  `compare-application-versions`, `compare-javascript-export-shapes`,
  `compare-source-to-bundle`, `compare-static-and-observed-endpoints`, and
  `reconcile-javascript-runtime`.
- `import-managed-reconstruction`, `verify-managed-native-boundaries`, and
  `project-managed-application-graph`.
- `project-android-application-graph`, `project-apple-application-graph`, and
  `project-harmony-application-graph`.
- `compare-wasm-interfaces` and `inspect-analysis-view`.

For `inspect-analysis-view`, the request's source reference selects a parent
from the bundle for every supported view kind. Bundles exported from MCP work
for these commands. Its inline source form cannot also select a bundle.
An `evidence-file` source accepts a standalone Evidence record or a bundle.
When either file input resembles an analysis snapshot, the error identifies
the snapshot. Follow the [snapshot Evidence workflow](#use-snapshot-evidence-in-file-based-workflows)
to export session Evidence.
A missing ID is refused with `details.reason: "missing"`;
supplying a bundle does not make incompatible Evidence valid for a workflow.
`compare-managed-members` keeps its two assembly paths and the
[member inspection options](#managed-assemblies-net) it applies to both sides,
and `compare-process-captures` keeps its two capture Evidence JSON paths. The bundle
option above selects an input. Producers write a new bundle with
`--evidence_output`.
File selectors remain available only on contracts that explicitly support them.

Compare two artifact inventories with `compare-artifacts`. It takes the same
`left` and `right` input as MCP `compare_artifacts`: complete Evidence, or an
`evidence-file` source with an optional `evidence_id` that selects one record
from a bundle. Relative paths resolve from the working directory.

Use `--detail complete` when saving the inspections for comparison or clustering.
Otherwise, an inventory over the [agent result budget](../reference/limits-and-recovery.md#agent-result-budget)
can leave a summary in the redirected file. Neither command can use that file
as a complete inventory.

```bash
rea inspect-artifact old.zip --detail complete --json > old.json
rea inspect-artifact new.zip --detail complete --json > new.json
rea compare-artifacts '{"left":{"kind":"evidence-file","path":"old.json"},"right":{"kind":"evidence-file","path":"new.json"}}' --json
```

A one-shot `compare-artifacts` command keeps no session Evidence, so it refuses a
`retained-evidence` source with `details.reason: "missing"`. Select the record
from a saved bundle instead.
For an artifact summary selected from a bundle, include its complete parent
inventory in the same bundle. The command resolves that parent from the
authenticated file records; a summary-only file cannot supply missing facts.

`rea cluster-artifacts` reads two or more complete inventory or inspection
Evidence files and partitions them by exact root content digest. It indexes
byte-identified content as shared, partially shared, unique or unresolved.
`--shared-member-minimum` sets how many members establish sharing;
`--offset` and `--limit` page family rows only.

The JSON output is Evidence: `parameters.members` preserves each caller path
and its source Evidence ID, and `normalized_result` carries the clustering.
Use `--max-members`, `--max-index-nodes` and `--max-working-bytes` to adjust
processing budgets. A refusal reports the exhausted limit and recovery.
Incomplete inventories cannot establish uniqueness; unresolved singleton
groups remain distinct from proven unique content.

```bash
rea cluster-artifacts --member old.json --member new.json \
  --detail summary --evidence_output clusters.json --json
```

`clusters.json` contains the complete result and source Evidence bundle.
CLI inputs are complete Evidence files; live retained references belong to MCP.
See [MCP tool results](../reference/mcp-contracts.md#tool-results) for shared
Evidence and delivery fields.

## Import historical source

Historical source inventories preserve exact filenames, including literal backslashes
on POSIX hosts. Relative import lookup uses the recorded source file's owning
directory and decodes URL percent escapes once; encoded slash, NUL and malformed
escapes remain unresolved. A decoded backslash remains part of a filename rather
than a directory separator. This inventory lookup does not claim that Node can
load that filename or apply Node's runtime file-URL admission policy.

Import an older source tree to compare with the current artifact:

```bash
rea import-reference-source /absolute/path/to/source
rea import-reference-source /absolute/path/to/source --detail summary --outline-depth 2 --json
rea import-reference-source /absolute/path/to/source --exclude-paths '["vendor/","*.generated","!keep.generated"]'
```

The default (`--detail full`) returns the complete `HistoricalSourceGraph`.
Choose `--detail summary` for a `HistoricalSourceSummary` of that same committed
inventory: its `HistoricalSourceManifest` contains the semantic graph and root
digests, with provenance, VCS facts, languages, manifest paths, entry and
relationship counts, parse-failure counts, file/directory states, exclusions
and limitations. The summary is a presentation view, not a graph accepted by
source-to-bundle comparison; keep the full output for that workflow.

Known filesystem failures commit the operation, parsed errno, entry-relative
location and recovery guidance. Entry `local_diagnostics`, when present,
retains the exact host message, including local paths, outside the semantic
graph commitment. Equivalent permission failures therefore retain their manifest
identity after relocation while preserving original source diagnostics in full
output and visible summary outline entries. Other substantive limitations still
participate in the graph commitment.

An unreadable child directory remains a partial inventory entry. Directory-scoped
ignore policy is required before enumerating a directory that can be opened;
an unreadable or invalid policy still fails the import. Project negations cannot
override defaults or caller exclusions; caller patterns retain their own ordered
negations. Configured secret exclusions remain final.

In the `--exclude-paths` example above, `!keep.generated` restores a
root-level `keep.generated`. It cannot restore `vendor/keep.generated`
because `vendor/` stops traversal at the directory. To keep that file,
exclude the directory's children and leave the directory open for traversal.

```bash
rea import-reference-source ./source --detail summary \
  --exclude-paths '["vendor/*","*.generated","!keep.generated"]' --json
```

With no other exclusions, `outline.entries` now includes both copies of
`keep.generated`. A sibling such as `vendor/pkg.js` appears in
`exclusions` with pattern `vendor/*`. Check the excluded path before
increasing the outline depth. A deeper outline cannot reveal a file the
importer never visited.

`--outline-depth` requires `--detail summary` and accepts a nonnegative safe
integer. Depth 1 shows root children, depth 2 (the default) also shows their
children, and depth 0 omits all outline entries. Paths retain canonical Unicode
code-point order. `outline.omitted_entry_count` counts only inventoried entries
hidden by the chosen depth; it does not count unexamined children of excluded or
unreadable directories, or change `inventory_state`. Exclusions and source
limitations remain separate from this presentation omission.

`file_sizes.known_bytes` is the exact sum of known inventoried file sizes as
decimal text, so large sums cannot lose integer precision. Unknown sizes count
in `file_sizes.unknown_file_count`; excluded or unexamined paths are not included
in that total. A zero known-byte sum therefore does not establish an empty source
tree. Full output retains individual file hashes, relationships and parse-failure
diagnostics. Summary mode performs the same import and cleanup, then projects
the committed result without rereading source files. It reduces the selected
output, not the amount of source examined. A shallow tree or many exclusions can
still produce a large summary; depth 0 removes the outline but preserves the
other facts. No fixed output-size or runtime improvement is promised.

Import failures use the shared error contract (`code`, `category`, `message`,
`retryable`, and `remediation`). When reads completed before failure,
`details.diagnostics.partial` retains the reader facts, with file bytes as
arrays of byte values. Unresolved cleanup uses `cleanup_incomplete` and
retains the source failure and resource paths in `details`.

The import records hashes and metadata for the supplied files, separately
from observations of the current app. For a directory inside a Git checkout,
it records the HEAD of the nearest enclosing repository; whether the working
tree matches that commit remains unknown. Root selection follows filesystem
symlink/parent semantics before canonical identity is derived. It honors
`.gitignore` files at the selected root and in traversed child directories,
with patterns relative to their containing directory and deeper negations
applied only when the parent was not excluded. Matching uses the nearest
repository's local `core.ignorecase` setting (false when unset), including the
shared configuration of linked worktrees. Policy and Git metadata reads retain
their descriptor cleanup under the import's resource owner; unreadable policy
is a typed failure, not an empty policy. Above-root `.gitignore` files, global
excludes, `.git/info/exclude`, config includes and worktree-specific config are
not loaded. The import also applies default exclusions for common generated and dependency paths such
as `node_modules/`, `dist/`, and `*.log`. Pattern-based exclusions record the
matched pattern and whether it came from project, default, caller, or sensitive
path policy. Links into excluded paths retain their internal target metadata;
the exclusion explains why the target has no inventory entry, and the inventory
remains partial. Every exclusion records `entry_kind` (`unknown` when the
importer could not observe the kind); a saved graph whose exclusion lacks it is
malformed. An excluded ancestor proves an internal descendant only when its kind
is `directory`.
Set `REA_REFERENCE_SECRET_PATTERNS_JSON` to a JSON array of ignore
patterns when you want to mark selected paths as sensitive; those patterns are
reported separately as configured-secret exclusions.

Re-import saved graphs whose pattern-based exclusions lack `pattern` before
using them in source-to-bundle comparisons.

Entries that change during an import retain an unavailable-entry diagnostic
alongside readable siblings. If enumeration of an already admitted root fails,
the graph keeps its observed children and records the root failure as a
top-level limitation. That partial inventory does not establish absence among
unexamined children. POSIX directory-entry bytes that are not valid UTF-8 cannot
be represented as graph paths; the containing directory (or root) is marked
unsupported, and REA does not access the entry through a replacement-character
name. Symlink targets are read as bytes too: a target that is not valid UTF-8
is retained as an unreadable symlink with its bytes reported in the limitation,
and is never resolved through a replacement-character path. Readable siblings
remain inventoried.

JavaScript and TypeScript import parsing requires valid UTF-8. Malformed source
bytes retain their original hashes and sizes with a decoding diagnostic; REA
does not infer module targets from replacement characters. Exact dynamic-import
strings, expression-free templates and runtime-transparent TypeScript wrappers
retain their targets; computed imports remain unknown. TypeScript import-equals
dependencies remain `requires` relationships whether or not they are exported.
Historical dependencies also include TypeScript import types (`import("./dep").T`
and `typeof import("./dep")`) and declarations inside ambient module bodies;
these source relationships do not assert runtime loading. Language labels retain
the conventional case-sensitive `.C` (C++) and `.M` (Objective-C++) suffixes.

REA derives historical CommonJS paths only when the selected loader and its
base are proven: this includes the exact
`createRequire(new URL("./file.cjs", import.meta.url))` form and
`require.resolve` with `{ paths: [__dirname] }`. Exact optional-call forms such
as `require.resolve?.("./dep.cjs")` use the same loader and mutation facts. The
nearest inventoried package manifest supplies `.js`/`.ts` package facts to the
shared parser; explicit filename modes take precedence. A known ES module has no
implicit CommonJS wrapper, including when a factory is derived from an unbound
`require`. An unreadable, excluded or malformed manifest, or package scope outside
the selected inventory, leaves otherwise unproven loader resolution unknown with
the requested specifier and a reason. A nearest manifest without a `type` field
uses the shared parser's JavaScript module-syntax facts. Unresolved TypeScript,
JSX compilation and declaration contexts do not establish runtime wrapper bases.
Other custom bases and search options remain partial with unknown resolution and
the literal requested specifier. Overwritten resolver methods retain that uncertainty; they are not
attributed to Node. `require.main` is a module object, so calling it does not
establish a loader reference. These relationships do not establish execution;
Node's [`require.resolve`](https://nodejs.org/docs/v24.22.1/api/modules.html#requireresolverequest-options)
performs lookup without loading the target. An excluded `package.json`
also leaves package-directory selection unknown rather than treating the
manifest as absent and applying an `index` fallback.

Import requests use URL pathname semantics: query and fragment remain request
identity, percent escapes decode exactly once for inventory lookup, and encoded
separators or malformed escapes retain an unresolved relationship and diagnostic.
URL-bearing relationships retain the authored `source_specifier` separately from
the inventoried `to` path; distinct query/fragment requests remain distinct even
when they name the same file. CommonJS requests retain literal filename semantics
for percent signs, query marks and fragments.

Historical-source import requires safe no-follow file opens on Linux or
macOS. Native Windows returns `unsupported_host`; use Linux REA inside WSL
or another supported host. See
[source-to-bundle comparison](../guides/javascript/javascript-application-workflows.md#historical-source-to-bundle-comparison)
for mapping identities, inferences and unknowns.

## Capture runtime behavior

Choose the guide for the target and intended interaction:

- [Browser observation](../guides/web/browser-observation.md): inspect a selected page through CDP.
- [Browser scenarios](../guides/web/browser-scenario-contract.md): run declared interactions and capture their results.
- [Electron observation](../guides/javascript/electron-observation.md): inspect an Electron renderer or capture an application scenario.
- [Electron fuses](../electron-fuses.md): read packaged fuse bytes before expecting `--inspect` to reach an Electron main process.
- [Node/Electron Inspector](../guides/javascript/javascript-runtime-observation.md): record script locations and execution contexts.
- [Process capture](../guides/runtime/process-capture.md): run an executable and compare terminal, exit and filesystem observations.
- [Desktop application capture](../desktop-application-capture.md): launch a Linux desktop application and record its windows and home-directory state at checkpoints while it is used.
- [Desktop application state](../desktop-application-state.md): read a capture folder into the application's state files, typed views of each version and kinds of change.
- [Desktop application export](../desktop-application-export.md): write a capture folder as an agentenv computer app bundle with its class, skill and seed.
- [Desktop application tasks](../desktop-application-tasks.md): describe how a capture's files changed, then validate an agent-written task against the capture and export it with its verifier.

Runtime requests name the target and actions. Launched targets run with your
user permissions; consult the chosen guide for host requirements and effects.

## Start the MCP server

Start REA's MCP server with `rea mcp` (or `rea --mcp`). The per-command
`rea <command> --mcp` form returns `MCP_MODE_REMOVED` and points to
`rea mcp`.

## Serve MCP over streamable HTTP

`rea mcp` speaks stdio to the client that launched it. To serve the same MCP
catalog over streamable HTTP for one local client, such as an agent environment
runtime, start the dispatcher entry with `--http`:

```sh
rea mcp --http --port 8765
```

`--host` and `--port` default to `MCP_HOST` and `MCP_PORT` from the environment,
then to `127.0.0.1` and an ephemeral port. Unset the variables to use
those defaults. A blank `MCP_HOST` fails validation, and the port must be
decimal digits without spaces or leading zeros. Use `0` for an ephemeral
port. Both `MCP_PORT=00` and `--port 00` fail before the listener starts.

Each flag overrides only its own setting. If a launch script sets a
blank host and a zero-padded port, `--host 127.0.0.1` alone still leaves
the port error. To check both settings in one run, use
`rea mcp --http --host 127.0.0.1 --port 0` and read the assigned URL
from stderr.

A bind outside loopback requires
`MCP_ALLOWED_HOSTS` or `--allowed-hosts`, a comma-separated list of client host
names or IP addresses without URLs or ports. On a loopback bind the declared
names are admitted in addition to the loopback names.

Repeat `--allowed-hosts` to append names, or put multiple names in one
comma-separated value. All occurrences are validated together and deduplicated
after hostname normalization; the explicit list replaces `MCP_ALLOWED_HOSTS`.

For example:

```sh
rea mcp --http --host 0.0.0.0 --allowed-hosts 127.0.0.1,rea.lan
```

Requests with a different `Host` or browser `Origin` receive `403`; a missing
`Origin` is accepted. The announced client URL uses the bound hostname when
admitted, otherwise the first declared hostname, with the actual bound port.
It is written to stderr as one JSON log line (`"msg":"MCP transport listening"`) whatever `REA_LOG_LEVEL`
is set to; nothing is written to stdout. `rea mcp --http --help` lists the accepted options. The listener serves
one client at a time: a session ends with the client's `DELETE`, and a client
that connects while another session is open takes it over, so a client that
exited without ending its session needs no restart. The listener runs until
SIGINT or SIGTERM and does not stop when stdin closes. See
[transports](../reference/mcp-contracts.md#transports) for the session, `Host` header and
shutdown contract. Client registrations written by setup and the MCP registry
entry keep stdio.

## Serve an environment manifest

```sh
rea environment-serve manifest.json --evidence capture.json --port 8765
```

Use the Evidence file named by the manifest's `parent_evidence_id`. REA
validates the pair before listening. It serves MCP at `/mcp`, a card at
`/.well-known/agent-env.json`, and the data plane at `/agentenv`. It serves
from derived state when available and falls back to replay with a warning.
Use `--replay-only` to select replay. See
[serve a manifest](../agent-environments.md#serve-a-manifest) and
[state-backed serving](../agent-environments.md#serve-from-the-state).

The default address is loopback with an ephemeral port. `--host` and
`--port` override `MCP_HOST` and `MCP_PORT`. A non-loopback bind requires
`MCP_ALLOWED_HOSTS`. Set `ENVIRONMENT_NAME` to rename the environment.
Read the listening URL from the JSON log on stderr.

## Build an environment bundle

```sh
rea environment-build grafana.har ./grafana --json
```

Provide a HAR file or saved capture Evidence. REA derives the manifest and
state and exports the bundle in one command. Use `--dry-run` to preview
without writing. See the
[bundle workflow](../agent-environments.md#build-a-bundle-in-one-step) for
template rules, `--max-projection-bytes`, and the coverage report.

## Export an environment bundle

```sh
rea environment-export manifest.json --evidence capture.json ./grafana-example --json
```

Export a previously derived manifest and its matching capture. Use a new or
empty output directory. The report lists files, the pinned package source,
and whether the bundle will serve from state. The
[export guide](../agent-environments.md#export-a-bundle) explains the layout,
`--package-tarball`, and the smoke task.

If an error includes
`details.partial_observation.kind: "environment-bundle-publication"`, inspect
the published output at the reported `directory` before retrying. Resolve
any reported cleanup first.

## Compare an environment with its application

```sh
rea environment-compare manifest.json --evidence capture.json --probe probe.json --json
```

Compare the environment with saved probes of its source application. Repeat
`--probe` for each capture. The comparison reads local files and needs the
response bodies, plus request bodies for any writes. See
[fidelity checks](../agent-environments.md#measure-fidelity-against-the-application)
for probe preparation and report interpretation.

## Report version and runtime

`rea --version` prints the package version. Add an output format to get the
version with the runtime and platform context that a support request needs:

Version reports do not initialize analysis providers. Invalid global settings
or output options still report their usual errors.

```bash
rea --version --json
```

```json
{
  "name": "rea-agents",
  "version": "6.7.0",
  "runtime": { "id": "node", "version": "24.22.1" },
  "platform": "linux",
  "architecture": "x64",
  "supported_runtime": {
    "range": "^22.23.4 || ^24.22.1 || >=26.12.1",
    "satisfied": true
  }
}
```

| Field                                | Meaning                                                                                                        |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `name`, `version`                    | Published package name and version; `version` matches plain `--version`.                                       |
| `runtime.id`                         | `node` or `bun`.                                                                                               |
| `runtime.version`                    | Version of that runtime.                                                                                       |
| `runtime.node_compatibility_version` | Bun only: the Node.js version it reports compatibility with.                                                   |
| `platform`, `architecture`           | Node.js `process.platform` and `process.arch`, such as `linux` and `x64`.                                      |
| `supported_runtime.range`            | Supported Node.js range.                                                                                       |
| `supported_runtime.satisfied`        | Whether this runtime is supported, judged as `rea doctor` judges it; Bun by its Node.js compatibility version. |

The field names are stable. The report contains no paths, environment values,
user or host names, and it starts no provider and reads no target.

For a version report, `--format` accepts `json`, `jsonl`, `yaml`, `md`, and `toon`.
JSON is indented on a terminal and compact when piped or redirected. JSONL
writes one record. CSV and TSV require a row collection, so
`rea --version --format csv` and its TSV equivalent exit with status `1` and
`UNSUPPORTED_OUTPUT_COMBINATION`. To get a tab-separated row with the package
version, runtime version, and platform, pass the JSON report to `jq`:

```bash
rea --version --json | jq -r '[.version, .runtime.version, .platform] | @tsv'
```

`--help` takes precedence. Both `rea --version --json --filter-output version`
and `rea --version --json --full-output` print the plain version.
`rea --version --json --token-limit 5` returns
`UNSUPPORTED_OUTPUT_COMBINATION`. Use `rea doctor` for provider and host readiness.

## Output and exit status

Commands reject surplus positional arguments before execution, including commands
that accept no positionals. Use `rea <command> --help` for the declared argument
shape; a final variadic argument continues to accept multiple values.
`rea mcp add` accepts options only and rejects unknown options before reading or
backing up client settings or starting registration. Its `--agent` and
`--command`/`-c` options accept spaced and equals forms. Values must be nonempty.
If another flag follows a spaced option, registration stops and reports the
missing value. Keep each option next to its value, even when using global
flags. For example, use `rea mcp add --agent amp --no-timings --json`.

For the registration schema, run `rea mcp add --schema --format json`.
Registration reports and schemas are complete documents. Use `--format json`,
`yaml`, `md`, or `toon`. REA rejects JSONL, CSV and TSV before writing settings.
For successful TOON output, a token window over a missing field prints
no report or schema.

Registration command text is a launcher format, not a shell program. ASCII spaces
separate words; single and double quotes delimit adjacent fragments of a word.
Backslashes, tabs, variables and shell punctuation are literal data. Quoted empty
arguments are preserved, including an empty argument after the executable. An
empty executable, unfinished quote or NUL character fails before registration. For example:

```sh
rea mcp add --agent cursor --command '"/path with spaces/server" "" --mcp' --json
```

The registered executable is `/path with spaces/server`, with arguments `""` and
`--mcp`. Windows backslashes use the same literal rules after the invoking shell
has passed the option value. With no `--command`, REA uses its exact current
runtime and entrypoint arguments without converting them to text and parsing them
again. No package acquisition or server execution occurs during registration.
`--no-global` refuses any selection requiring global storage before writing files.

`rea mcp add --schema --json` returns the named input and output JSON Schemas.
Successful and partial registration reports contain the exact `command`, `args`
and a `clients` outcome list. `ok` is true only when every selected client is
configured or unchanged. Failed clients retain actionable errors; cancellation
marks remaining clients `not_started`. A failed client does not erase a successful
sibling's receipt. Existing settings and environment overrides survive refresh;
backups identify the original bytes, and identical repeats create no new backup.
Client IDs are case-insensitive for the helper-compatible catalog; documented
aliases include `droid`/`factory`, `gemini`, `grok`, `kilo`/`kilocode`, `kimi`,
`kiro`, `mastra`, `pi-agent`, `hermes-agent`, `cline-vscode`, and
`codeium`/`cascade`. `github-copilot` and `github-copilot-cli` select native
Copilot configuration. Use `vscode` or `vscode_local` for VS Code's Local
harness. Amp uses `--agent amp`.

Kilo project registration follows its native configuration layers and requires a
verified Git worktree. Selected `KILO_CONFIG`, `KILO_CONFIG_DIR` and
`KILO_CONFIG_CONTENT` overrides remain authoritative. A conflicting higher-priority
source must be updated before registration can succeed; readonly layers are never
copied into the selected file. An unknown project root fails before writing and
does not fall back to global settings.

`rea mcp add --command` accepts stdio launcher text. An HTTP(S) URL in the
executable position is refused before any settings change; configure remote MCP
transport in the client's own settings. Launcher arguments that happen to
contain URLs remain arguments.

`rea mcp doctor --json` checks production MCP startup and reports child logs in
`diagnostics`. It drains stderr while retaining at most its first 64 KiB of raw
bytes as text, omitting a final UTF-8 code point if it crosses that byte limit.
`stderr_bytes` counts all observed bytes, including omitted output;
`stderr_truncated` indicates that output exceeded the retention limit. The same
diagnostics appear inside the report when `--full-output` is selected. Log
truncation alone does not change the diagnostic health or exit status. More than
32 MiB of combined child stdout and stderr stops the child and fails the check
in progress.

Doctor owns the server's process group on POSIX hosts, or its Job Object on
Windows. Before reporting, it stops that process family, including POSIX
descendants in other process groups that inherited its run token. If that
cleanup cannot be confirmed, the report keeps its earlier checks and adds a
failed `cleanup` check with the reason and retained run identifier.

The default terminal format is TOON. Complete TOON results are validated
before stdout receives the document. Large results use a private file in the
system temporary directory until delivery finishes and need free space there.
If closing or removing that stage fails, CLI shutdown retains and retries its
cleanup in order. The reported cleanup failure preserves any original formatting
or temporary-storage refusal. SIGINT/SIGTERM remain owned through staging,
delivery and cleanup: pending I/O settles before further writes stop and the
stage is removed.
A document can exceed the runtime's string limit when each encoded line fits.
Staging limits the encoded text kept in memory. The TOON encoder still
normalizes the input tree before yielding lines, so working memory also
depends on the size of the input and the longest encoded line.
Token counting and token windows require a complete formatted string. For structured
TOON output, every selected key and string must contain well-formed UTF-16,
including values outside the requested token window. Use `--filter-output` to
select a representable field, or JSON or YAML to retain unpaired surrogates.
YAML preserves trailing blank lines in selected text. For example, parsing
the YAML output for `"report\n\n"` returns exactly two trailing line breaks.
YAML also preserves spaces in fields made up entirely of blank lines.
Double-quoted YAML strings use JSON escapes without line wrapping to preserve
single-space lines and characters that span multiple UTF-16 code units.

Parse YAML before comparing filtered values. The same string can use quoted
escapes or an indented block depending on the selected fields.

Use `--json` to stream the result without TOON staging or to save it for a
JSON consumer. Valued output flags (`--format`, `--filter-output`,
`--token-limit`, `--token-offset`) accept `--flag value` or `--flag=value`; a
missing value fails with `MISSING_OUTPUT_VALUE` before the command runs.
Commands using the shared output parser report `INVALID_OUTPUT_VALUE` for
malformed format values and invalid token bounds before execution. These errors
use YAML or JSONL when selected and JSON otherwise.

`mcp doctor` reports `VALIDATION_ERROR` for an invalid `--format` value. A
missing format value reports `MISSING_OUTPUT_VALUE`.

Use `--format json` for a complete report from `mcp add`, `config --set`,
`config --unset`, `evidence-export`, `setup --yes` or `update`. These commands reject JSON Lines
before making changes because their reports have no JSON Lines collection.
Configuration writes and Evidence exports also reject CSV and TSV. Their
reports contain setting names or summary counts, with no rows of named fields.

For TOON and Markdown, token limits and offsets must be nonnegative safe
integers. `--token-offset 0` starts at the beginning and leaves the end
unbounded if you omit the limit. `--token-limit 0` selects no tokens and
still prints a truncation marker for a nonempty document. JSON, JSONL, YAML,
CSV and TSV reject token windows with `UNSUPPORTED_OUTPUT_COMBINATION`, even
for a zero offset. Use `--filter-output` or command pagination instead.

A TOON token window can remove quotes from a selected string even when the
whole value fits. For example, a decoder reads bare `42` as a number.
Omit token-window flags when feeding the selected value to a TOON decoder.

`--json` is indented on a terminal and compact when piped or
redirected, which keeps large results smaller for agents and scripts; pipe
through `jq .` for indented files. A formatting refusal exits nonzero even when
the underlying operation succeeded.

In `--format md` headings, dots separate nested keys. REA quotes a key as a
JSON string if it is empty, contains a dot, or starts with a double quote.
For example, a literal key named `build.id` appears as `"build.id"`, while
`id` under `build` appears as `build.id`.

`--format md` escapes backslashes, pipes, and inline Markdown syntax in table
headers and cells so source text is displayed literally, and renders cell line
breaks as `<br>`. Underscores between letters or digits, as in `source_index`,
cannot form emphasis and stay unescaped. These are presentation changes; retained
Evidence and JSON output keep the original values. Nested objects and arrays
use JSON inside their owning Markdown cells, retaining the field names and
values. A column skips alignment padding when a long value would more than
quadruple its text length. If more than three quarters of the cells would be
missing, the table shows one JSON object per row in a single `Record` column.
Both layouts keep the original row order and values.

Markdown refuses selected NUL characters and unpaired UTF-16 surrogates because
renderers or UTF-8 output would substitute them. TOON refuses selected unpaired
surrogates for the same UTF-8 reason. These checks also apply to `--token-count`
after `--filter-output` selects the fields to count. Use JSON or YAML to retain
those values.
An authored replacement character and valid supplementary characters are not
treated as malformed.

`--format csv` and `--format tsv` export one selected row collection. Select an
exact array path with `--filter-output` and provide comma-separated direct
scalar columns with `--columns`; column order is the output column order:

For an artifact inventory request that selects the `occurrences` collection
and includes `logical_path` and `artifact_id` in its view fields:

```bash
rea inspect-analysis-view request.json --format csv \
  --filter-output normalized_result.items --columns logical_path,artifact_id
```

The first line is a REA metadata record,
`# rea-delimited-v1 <JSON>`. It carries the selected path, view request, limitations and unknowns,
coverage, source coverage and completeness, command, and duration. When the
selected array occurs inside this metadata, its position is set to `null`
so the rows appear only in the table. For example, selecting
`normalized_result.source_coverage.issues` with `--columns code` leaves
`source_coverage.issues` set to `null` and keeps the other coverage fields.
A `null` value can also mean the result did not provide that fact. It does not
establish complete coverage. When exporting
`guidance` matches, check `pagination.has_more` and pass
`pagination.next_cursor` to `--cursor` with the same query to continue.
`pagination.total_matches` counts matches across all pages.
For paged `inspect-evidence-bundle` summary `records`, repeat the same request
with `offset` set to `pagination.next_offset` until that field is `null`.
`pagination.matching_records` counts records matching the filters across all pages.
When exporting `normalized_result.events` from `inspect-evtx-archive` or
`inspect-nettrace`, `pagination.returned` counts events on this page and
`pagination.total` counts events across all pages. Pass `pagination.next_offset`
to `--offset` on the same input until it is `null`. These offsets apply only to events.
The same continuation rule applies to `normalized_result.ranges` from
`inspect-elf-unwind-ranges`, `entries` from `inspect-pe-unwind-ranges`,
`classes` from `inspect-cpp-classes`, `units` from `inspect-dwarf-units`
and `rows` from `inspect-delphi-map`. Keep the original filters and use a
positive limit. Only the named array carries its report's page metadata.
For DWARF units, `pagination.returned` counts the units in this export and
`pagination.total` gives the report's `total_units` across all pages.
For a Delphi MAP, check `pagination.status` and `pagination.table_present`
before interpreting `pagination.observed_matches`.
For `inspect-macho-function-starts`, the `pagination` fields `returned`, `total`
and `next_offset` refer to the selected table, either `normalized_result.starts`
or `normalized_result.data_in_code_entries`. Check `kind` to see which tables
the command requested. With a positive limit, pass the selected table's
`next_offset` to `--offset` until it is `null`. A zero limit returns counts only.
For [`inspect-ntfs-journal`](../guides/native/ntfs-metadata.md#page-the-journal-and-mft-independently),
follow `pagination.next_offset` separately for each table on unchanged inputs.
For `normalized_result.rows`, pass the byte offset to `--start-file-offset`
even if the page contains only padding. The limit counts rows.
For `normalized_result.mftMetadata.record_headers`, pass the record index
to `--mft-record-start` with `--mft-record-limit` between 1 and 32. The default
limit of zero can leave the next index at zero. A `null` continuation means
that table has no further page. Check the last journal coverage row for
decoding errors before assuming the reader reached the end of the file.
For `search-bytes` and `search-instructions`, follow `pagination.next_cursor`
for matches and for the byte ranges examined on each page (`searched.blocks`).
Export skipped blocks and instruction scope ranges once. These describe the
whole search scope and have empty `pagination` metadata.
For `trace-native-values`, use `pagination.next_offset` for `normalized_result.nodes`
and the `edges` sourced by those nodes. Export `procedures` and `unknowns` once.
They span all node pages and have no continuation offset. A truncated traversal
still reports `pagination.truncated` on those tables.
For `inspect-asset-catalog`, only `normalized_result.records` is paged.
The `catalogs` and `resource_key_matches` tables span all record pages and
have empty `pagination` metadata. Export each of those tables once.
The following line is the header.
CSV records use CRLF line endings; TSV records use LF. Cells containing the
delimiter, quotes, or line breaks are quoted and embedded quotes are doubled.
Values are emitted as UTF-8 without Unicode normalization. Missing and `null`
cells are empty. In a single-column export, an empty cell is written as `""`
so readers do not skip it as a blank line. Booleans and finite numbers use
their ordinary text forms.
String cells and headers that begin with spreadsheet formula syntax are refused
with a structured error; unpaired surrogates in selected cells or headers are
also refused. JSON retains those values unchanged.

Delimited output does not flatten nested Evidence or nested field values.
It returns a structured error and a nonzero status if the filter does not
select exactly one row array, a row is not an object, or a selected cell is
nested or formula-leading. JSON remains the complete canonical output; use it
to retain fields outside the selected columns or preserve exact formula-leading
text. Token counting and token windows are not
available for CSV/TSV because slicing would corrupt records or metadata.

`--filter-output` selects fields from successful command data. Classified failures
retain their complete typed diagnostic projection even when the selector matches
a field such as `code` or `message`, or names a missing field. `--full-output`
controls whether the outer `{ok, error, meta}` envelope is included.
Selected own JSON members, including `__proto__`, remain ordinary output data.
A comma can be followed by spaces or tabs, as in `setting, source`. If the
result already contains the exact key with that leading whitespace, that key
takes precedence. For array results, an exact key in any record takes
precedence for the entire selection. To request a literal leading space or
tab explicitly, put the path first or begin it with a dot, as in `setting,. source`.

Repeating a single field path selects it once. For example, `setting,setting`
returns the same scalar as `setting`. CSV and TSV accept `page.rows,page.rows`
as one collection. Distinct paths still require separate exports.

Filtering applies to command schemas and structured `--llms` and `--llms-full`
manifests before token counting or slicing. For example,
`rea config --schema --json --filter-output options.type` prints
`{"options":{"type":"object"}}`. The Markdown command index stays intact.

`rea <command> --schema --format json` (or `--schema --json`) returns the
input and global schemas (`args`, `options`, `globals`). When a command owns
a result contract, the JSON document also includes `outputSchemas`. For a
single contract, look up the CLI command name. For commands with several
contracts, such as `analyze`, `search` and `guidance`, look up the canonical
REA operation name. Other formats keep the input and global schemas only.

For example, `validate-browser-scenario` accepts the same scenario as
`capture-browser-scenario` and returns only `valid`, `actions` and `secrets`.
Only the capture command advertises a result schema.

Each JSON Schema uses Draft 2020-12 and describes the canonical result before
`--full-output` adds the `{ok, data, meta}` envelope. With `--detail summary`
and `--evidence_output`, CLI delivery uses `{summary, evidence_bundle}`. The
canonical schema describes the MCP summary envelope `{summary, delivery}`.

Check key presence separately from the command's exit status. For example:

```sh
rea config --get GHIDRA_INSTALL_DIR --json --filter-output setting,value
```

When the setting has no value, the object contains `"value": null`. A typo
such as `values` omits that key while the command can still exit successfully.
Selecting only an existing null field prints `null`. Selecting only a missing
field prints `{}`.

Array selectors retain an array result: `rows[0].name` selects the first row,
and `rows[-1].name` selects the last. A slice excludes its end index;
`rows[1,]` selects from the second row onward, `rows[,2]` selects the first two,
and `rows[]` selects every row. `[index]` requires a finite integer. A doubled
opening bracket in a single index, such as `rows[[0]`, fails before the command
runs. An index outside the array selects no rows.

Sibling array slices that select different fields are combined by original row
index and emitted in source order, regardless of selector order. Selecting a
whole parent row keeps that row intact and takes precedence over narrower fields
selected from the same row. For example, `rows[0,2].name,rows[1,3].version`
combines both fields for overlapping rows, while `rows[0,2],rows[1,3].version`
retains rows 0 and 1 whole.

For `cutter-command`, `--json-output` requests command-specific JSON from
Cutter when available. This is separate from `--format json`, which selects the
CLI result representation; the global `--json` flag selects that same CLI
representation.

Combine `--json-output` with bare `--json` when both Cutter command output and
the CLI result should use JSON; either argument order is accepted.

| Status    | Meaning                                                                                                                                                                                                                                                                                                                                                                                |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`       | The operation completed. Its result may include partial evidence, warnings or unresolved questions.                                                                                                                                                                                                                                                                                    |
| `1`       | The operation could not complete. Structured output identifies invalid input, permissions, cancellation, timeouts or another failure when available.                                                                                                                                                                                                                                   |
| `3`       | `audit-release-exposure` completed with `--fail-on` and an exposed check meets that severity. Unknown and unassessed checks do not change this status.                                                                                                                                                                                                                                 |
| `128 + N` | Signal-derived status. An unhandled signal may have ended the process, with the shell or runtime preserving the conventional status; a command may instead have handled the signal, waited for its operation and cleanup to settle, and assigned the same status (`130` for SIGINT, `143` for SIGTERM). In the handled case, it may also have printed a structured `cancelled` result. |

`rea mcp --http` is long-running and prints no structured result. It exits
`130` on SIGINT or `143` on SIGTERM after closing the listener, the session and
its providers, and `1` when that cleanup fails.

`rea environment-serve` is also long-running: it serves until SIGINT or
SIGTERM, closes the listener, then prints one structured
`{"status":"stopped", …}` document naming the URL, environment and tool count
and exits `130` or `143` through the shared cancellation handler below.
Refusals before binding (unreadable files, non-Evidence JSON, capture Evidence
in a format other than HAR, a manifest or state whose parent is not the
supplied evidence, an unbindable port) print a structured
error and exit `1`, as does a listener that fails after binding.
If shutdown fails, the command reports `cleanup_incomplete` with the retained
server resources. It preserves a primary listener diagnostic, or a
`shutdown_observation` naming the requested shutdown and its URL, environment,
tool count and Evidence identifiers. The successful `stopped` document is
returned only after cleanup is confirmed. The same in-process server owner
retains failed stages for retry; the CLI exposes no separate retry command.
`rea environment-build` is one-shot too: it prints its report and exits `0`,
or prints the refusing stage's structured error and exits `1`, writing nothing
when the refusal comes before the bundle is written. SIGINT cancels it with a
`cancelled` error; a cancellation before the bundle stage writes nothing.
A `cancelled` result does not by itself determine the exit status. Commands
that handle SIGINT or SIGTERM assign `130` or `143` after their operation and
cleanup settle; their structured result can be printed before that status is
assigned. Read the process status and typed result separately.

Commands with `--evidence_output` save the complete Evidence bundle before
delivering the selected view. For committed-file receipts, retained partial
Evidence and missing source records, see
[Evidence publication and source recovery](../reference/mcp-contracts.md#evidence-publication-and-source-recovery).
Other outputs have their own receipt shapes; for example,
[environment export](#export-an-environment-bundle) reports a published directory.

A failure that carries partial Evidence in `details.partial_observation`, such
as `provider_timeout` or `resource_constraint`, publishes that partial Evidence
to `--evidence_output` under the same new-file and atomic rules, then keeps its
error code, message and remediation when cleanup is confirmed. With `--detail summary`,
`details.partial_observation` holds the summary view of the partial Evidence
instead of the complete record, and `details.diagnostics.evidence_bundle`
reports the written path and byte count. Linked source records must all be
available before publication; missing sources leave the destination unchanged
and are reported in `details.source_closure`. A provider cleanup failure can
still publish its captured Evidence without clearing the cleanup error or its
resource ownership. If publication is refused before commit, for example because
the file already exists, the complete partial Evidence stays inline and `details.diagnostics.evidence_bundle_error` gives the
refusal's code, message and a limitation. A refusal after commit keeps the
receipt in `details.diagnostics.evidence_bundle` and the delivered view: when
staging cleanup stays incomplete, the code becomes `cleanup_incomplete`, the
original failure is retained in `details.execution_failure`, and `details` also carries `published`,
`published_path`, `bytes`, `cleanup: "incomplete"` and `resources`, as for a
successful run, and a later cancellation reports `cancelled` in
`evidence_bundle_error` with the signal's exit status. Without
`--evidence_output`, and for cancellation before publication or raw provider
observations, the failure output is unchanged.

When the reader of piped output closes early, as `rea ... | head` does, the
CLI stops writing, prints no error and exits `141` (`128 + 13`, the status of a
SIGPIPE-terminated writer). The operation itself may have completed; only its
output was declined.

`inspect-artifact` also returns a structured cancelled result. Its logging
wrapper sits outside the cancellation handler and replaces the signal-derived
status with the analysis failure status, so it exits `1`. Setup has its own contract: cancellation exits `0`. Treat the
structured result and process status as separate signals when scripting
cancellation.

`setup --dry-run` returns `planned` and exits `0`. For `setup` and
`environment-build`, explicit `--dry-run=true` and `--dry-run=false` are
accepted; empty or other values fail with `PARSE_ERROR` before any changes.
Every supplied value is checked even when a later occurrence overrides it.
A cancelled setup also exits
`0`. Setup returns `1` for `needs_confirmation` or `needs_human`.
`doctor` returns `1` when required checks in its selected readiness scope fail;
unavailable optional providers remain informational for unrelated tasks.

Enable `pipefail` in a supporting shell so a downstream formatter preserves
REA's failure status:

```bash
set -o pipefail
rea inspect-artifact ./app.asar --json | jq . > inspection.json
```

`--token-count` reports a tokenx estimate for the selected emitted document,
including a requested full-output envelope and metadata. JSON uses the same
terminal indentation or compact piped representation as normal output; JSONL
uses its emitted line representation. The estimate includes the final newline. Its token cost depends on the preceding text.
Counting retains the existing bounded formatted-string allocation after capacity
admission; omit the flag to stream large JSON documents without materializing
the complete formatted text. Exhausted token windows display an empty range at
the total token count and have no next offset.

### `inspect-devicetree`

See [devicetree inspection](../devicetree.md) for examples, scan limits, and
retained views.

### PE TLS and load configuration

See [PE TLS and load configuration](../pe-load-config.md) for the command,
available fields, and read limits.

### PE overlay

See [PE overlay](../guides/native/pe-overlay.md) for the command and how it
reports bytes after a PE image.

### Binary hardening

See [binary hardening](../binary-hardening.md) for the command and how to
interpret ELF, PE, and Mach-O results.

### Release exposure

See [release exposure](../release-exposure.md) for the command, severity
thresholds, and exit status.
