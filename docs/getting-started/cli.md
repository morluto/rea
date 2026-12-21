# CLI and Evidence

Use the CLI for a direct inspection or a script. It uses the same application
workflows and evidence contracts as REA's MCP server. Each CLI invocation is a
separate process; save results when you want to use them in a later command.
For a pinned, noninteractive workflow with retained reports, see
[static analysis in GitHub Actions](../ci-analysis.md).

## Run a command

Use the flag spellings shown by `rea COMMAND --help`. For example,
`inspect-desktop-application` shows `--max-entries`. Older scripts can still
use `--max_entries`. Evidence export uses `--evidence_output`.

After [installing REA](installation.md), use `rea`. You can also run a command
without a global installation:

```bash
npx -y rea-agents@latest analyze-javascript-application /absolute/path/to/app --json
```

Use an extracted application directory or an ASAR as the target. The CLI applies the
agent result budget by default. A large graph can produce a summary with a
reference to the complete Evidence.
Generic `rea analyze PATH` selects this workflow for directories and `.asar`
files when neither `--provider` nor `--snapshot` is supplied. See
[JavaScript artifact reconstruction](../guides/javascript/javascript-artifact-reconstruction.md)
for results, integrity checks and coverage.

The complete application Evidence can be hundreds of megabytes for a real
application. When an agent or a person reads the result, save it to a file and
project a summary, a module page or one module from the saved Evidence:

```bash
rea analyze-javascript-application /absolute/path/to/app --detail complete --json > app-evidence.json
rea inspect-analysis-view '{"source":{"kind":"evidence-file","path":"app-evidence.json"},"view":{"kind":"summary"}}'
```

The CLI resolves the Evidence file path against the working directory. MCP
clients pass an absolute path. REA reads and validates the saved record, then
projects the requested view. The request stays small even for a large graph.

For the request argument, `inspect-analysis-view` tries inline JSON before
opening a file. If the request file has a name that is valid JSON, prefix it
with `./`. For example, `rea inspect-analysis-view 123` treats `123` as a
number and rejects it because the request must be an object. Use
`rea inspect-analysis-view ./123` to read the request from the file.
To read a file named `-`, use `./-` to avoid selecting standard input.

An argument that accepts inline JSON or a JSON file path also accepts `-`, which
reads the request from standard input, so a generated request needs no
temporary file:

```bash
jq -nc '{source: {kind: "evidence-file", path: "app-evidence.json"}, view: {kind: "summary"}}' | rea inspect-analysis-view -
```

Standard input is read once as a single UTF-8 JSON document without a
byte-order mark, and it is limited to 8 MiB. Put a larger request in a file.

Local file inspection commands reject empty paths and NUL bytes before resolving
relative inputs, auxiliary files or output destinations. An empty string never
selects the working directory; use an explicit `.` when selecting that directory
is supported by the command.

Command options use the kebab-case spelling that `rea <command> --help`
lists, such as `--max-rows`. The camelCase spelling of an option, such as
`--maxRows`, fails with `PARSE_ERROR` and names the documented flag:
`Unknown flag: --maxRows. Did you mean --max-rows?` Other unknown flags,
missing flag values and surplus positional arguments also fail with
`PARSE_ERROR` before the command runs.

An option shown as `<array>` in help takes one value per flag: repeat the
flag for each value, as in `--allowed-origins https://example.com
--allowed-origins https://example.org`. A JSON array string counts as one
value, not several. The word after an option that takes a value is that
value, even when it is spelled like one of REA's own flags:
`rea instrument-with-frida spawn ./program --script-file probe.js --argument
--version` passes `--version` to the program.

For a numeric option whose `--schema` also accepts decimal strings, the string
branch carries the same numeric range as the integer branch, so a client that
validates raw argv text rejects out-of-range tokens. Leading zeros remain
decimal: `--row-limit=0001` means one row, while `--row-limit=0` is invalid. A
lower bound is still published when the option has no upper bound, so only the
ceiling stays open. Refinements that are not a range, such as requiring a
power-of-two entropy block size, stay parser-only.

For example, a 334 MB Obsidian application Evidence file yields a summary view
of about 10 KB. Replace the view with
`{"kind": "page", "collection": "modules", "offset": 0, "limit": 32}` for a
module page. See
[JavaScript application workflows](../guides/javascript/javascript-application-workflows.md) for
views, feature traces and comparisons that take the same saved Evidence.

Add `--timings` to a command to write one JSON timing record to stderr. For
example, `rea inspect-elf-notes program --json --timings > result.json` keeps
stdout as a parseable result and writes
`{"rea_timings":{"version":1,"command_ms":42}}` to stderr. `command_ms`
measures CLI command dispatch and result delivery; it is not provider-only or
analysis-only time. The flag is off by default, and the record omits stages
that REA did not measure. Root version reporting does not dispatch a command
and has no command timing record. `rea mcp add --timings` reports the time
for a registration attempt, including one that fails argument validation.
Help, version and schema requests do not attempt registration.

Commands such as `analyze-javascript-application` can also write
`rea_progress` records to stderr. Keep stderr separate from the result and
read it one line at a time. To extract the timing object with `jq` while
keeping the original diagnostics:

```bash
rea analyze-javascript-application /absolute/path/to/app --json --timings > result.json 2> diagnostics.log
jq -R 'fromjson? | .rea_timings? // empty' diagnostics.log
```

## JSON Lines record output

Use `--format jsonl` to consume row-oriented results one record per line:

```bash
cat > observations-view.json <<'JSON'
{"source":{"kind":"evidence-file","path":"app-evidence.json"},"view":{"kind":"javascript-facts","property_keys":[],"offset":0,"limit":32}}
JSON
rea inspect-analysis-view observations-view.json --format jsonl > observations.jsonl
```

This request selects up to 32 observation identities and their provenance,
without observation property values.

This changes JSONL object-collection framing. Scripts that need one complete
report or a scalar field should use `--format json`. For a full application
graph, first project a supported analysis view rather than selecting an
arbitrary nested graph array.

A top-level array emits its elements in source order. An object must have one
clear `rows`, `items`, `records`, or `occurrences` array, directly or under
`page`. Evidence uses the same boundaries inside `normalized_result`.
Any other selection is refused before a record is written, including an
arbitrary report, a scalar, a nested array elsewhere, and a columnar object such
as the `inspect-sqlite-database --table` `normalized_result.rows`
(`{columns, values}`). The refusal is the caller error `invalid_request`
(`invalid_input`) and names the selection and its observed shape; the analysis
itself succeeded, so use `--format json` for the complete document. If several
collections exist, select one with `--filter-output`, for example
`normalized_result.rows` for an analysis view.

Object collections finish with a control record:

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
  "context": {
    "evidence_id": "ev_…",
    "normalized_result": {
      "coverage": {
        "status": "page",
        "examined": 10,
        "total": 100,
        "next_offset": 10,
        "exhausted": false
      }
    }
  }
}
```

This abbreviated example illustrates framing. The actual `context` preserves
all non-row fields, including Evidence subject, provider, authority, confidence,
locations, links, limitations, parent/view digests, pagination and coverage.
With `--full-output`, it also retains the command envelope and its metadata.
A data filter selects row fields/slices while this context remains available;
excluded peer record collections and unselected Evidence `raw_result` are not
restored. An explicitly selected `raw_result` remains selected. Retain the
original Evidence for complete observations.

`records.emitted` and `records.source` count the selected output and its source
array; they do not assert analysis completeness. Source coverage and unknowns
retain their original meaning. Existing row identities and indices remain
unchanged unless your field selection excludes them. Empty object collections
still emit metadata; an empty top-level array emits no lines. Bare top-level
arrays have no synthetic coverage record.

Command and output-validation failures emit `{"$rea":"jsonl/v1","type":"error","ok":false,"result":…}`
and retain the original diagnostic payload. The command owner reports failure
status; error-shaped caller data remains ordinary data. `$rea` is reserved
at the top level of a data record, so control records are unambiguous; collisions
are refused before rows are written. Nested `$rea` values are ordinary data.
A missing final metadata record or nonzero exit can indicate an interrupted
export; do not treat already emitted rows as a complete result.

`--token-count` estimates this exact representation, including metadata, one
line at a time. Errors remain error records even with token counting enabled.
Token windows cannot preserve JSON Lines and are rejected. JSON encoding and
stdout writes are incremental, including large escaped strings; this is output
streaming over a completed result, not incremental analysis. The analysis still
needs its normal resources. A single record must fit the runtime string limit
for token estimation; remove `--token-count` to stream a larger record.

Standalone version and MCP doctor diagnostics remain single JSON documents
in JSON Lines mode. MCP application results and Evidence contracts are unchanged.

## Shell completion

The CLI includes optional shell completion. Run `rea completions --help` to
see the available shells and their setup commands. For Bash, load the hook
into the current shell:

```bash
eval "$(rea completions bash)"
```

If Bash loads the hook but `rea mcp d` followed by Tab does not suggest
`doctor`, check both the registration and the command it calls.

```bash
complete -p rea
type -a rea
```

An alias alone can generate the hook, but the hook invokes the quoted
command `'rea'` on each completion request. Bash skips alias expansion
there. Make the `rea` executable available on `PATH` or use a Bash
function named `rea` that forwards `"$@"` to the same launcher. If an
alias and an executable coexist, check that they run the same version.

For zsh, initialize completion before loading the hook. If your shell already
runs `compinit`, place the hook after that existing initialization:

```zsh
autoload -Uz compinit
compinit
eval "$(rea completions zsh)"
```

The Bash hook supports macOS system Bash 3.2. It uses optional completion
features when the shell provides them and falls back to portable registration.
Completion includes standard global options and the active command's options;
`rea mcp ` offers only `add` and `doctor`. Output-option values remain data when
resolving the command scope.

For future interactive non-login Bash sessions, add the command to
`~/.bashrc`. Interactive login Bash sessions read the first available file in
`~/.bash_profile`, `~/.bash_login`, and `~/.profile`; add the command to the
file your shell reads, or have that file source `~/.bashrc`. Remove the command
from the startup file to stop loading completion, and run `complete -r rea` to
remove the registration from the current shell. These are manual, opt-in
steps.
Completion is a discovery aid; use `rea COMMAND --help` to confirm the
available options and subcommands.

## Managed assemblies (.NET)

For a .NET PE/CLI assembly, inspect its identity and deployment form before
inspecting members. These commands read metadata and Common Intermediate
Language (CIL) without loading or executing the assembly and require no native
analysis engine:

```bash
rea inspect-managed-artifact /absolute/path/Assembly.dll --json
rea inspect-managed-members /absolute/path/Assembly.dll --json
rea inspect-managed-members /absolute/path/Assembly.dll --type Example.Parser --json
```

Replace `Example.Parser` with an exact `full_name` from the member inspection,
or a declaring type name you already know. Omit `--type` to inspect all members,
or repeat it to select several types.
Selection limits decoding to the selected types; member references remain an
assembly-wide inventory, so the output can still be large.

Select `--detail summary --evidence_output /absolute/path/members.json` to
receive identity, selection, coverage, limitations and collection counts while
saving the complete original Evidence in a new bundle. Summary requires that
explicit destination; existing files are preserved. Later
`inspect-analysis-view` calls can page the exact parent from the saved bundle
without reopening the assembly. See
[CLI summary and saved member rows](../guides/managed/managed-code-analysis.md#cli-summary-and-saved-member-rows)
for the complete command sequence. With `detail` omitted, the CLI and MCP
return complete Evidence inline when it fits the
[agent result budget](../reference/limits-and-recovery.md#agent-result-budget),
and the retained summary otherwise; `--detail complete` always returns the
full inline response.

`compare-managed-members` is a composite command. It runs
`inspect-managed-members` on its baseline path and then on its candidate path,
with the same `--type`, `--max-snapshot-bytes` and
`--max-metadata-representation-bytes` options, and compares the two records as
MCP `compare_managed_members` does:

```bash
rea compare-managed-members /absolute/path/v1/Assembly.dll /absolute/path/v2/Assembly.dll --type Example.Parser --json
```

The comparison Evidence records both selected paths and those options. Two
identical spellings of one path select the same Evidence and are refused. When
the candidate fails, the error names its argument. Every failure keeps each
completed side's member Evidence in `details.argument_observations` as
`{argument: "left" | "right", observation}`, beside any
`details.partial_observation` the failing step retained itself, such as the
completed comparison when cancellation arrives as it settles.

Choose the workflow from the artifact's contents rather than its `.exe` or
`.dll` extension. The managed parser requires PE/CLI metadata; it does not
unpack .NET single-file hosts or decode IL2CPP. For the image, type and method
names in a Unity `global-metadata.dat`, use
[IL2CPP metadata](../il2cpp-metadata.md). NativeAOT method bodies require native
analysis. See the [managed-code guide](../guides/managed/managed-code-analysis.md)
for supported deployment forms, selection semantics, and coverage limits.

A managed assembly that embeds resources inventories them as
`dotnet-assembly` members. A `.resources` file extracted from it, such as a
WPF assembly's `.g.resources` with its BAML documents, is an artifact too:
inventory its named resources and extract them.

```bash
rea extract-artifact /absolute/path/App.exe --output-root /absolute/path/assembly --json
rea inspect-artifact /absolute/path/App.g.resources --json
rea extract-artifact /absolute/path/App.g.resources --output-root /absolute/path/resources --json
```

Serialized objects are listed by type and never deserialized. See
[.NET resource sets](../guides/managed/dotnet-resources.md).

Decode an extracted `.baml` view's element tree, names, bindings and resource
references without loading WPF:

```bash
rea inspect-baml /absolute/path/resources/views/mainwindow.baml --json
```

See [WPF BAML documents](../guides/managed/baml.md).

Recover the protobuf descriptors a managed assembly embeds, and a
FileDescriptorSet for decoding captured payloads:

```bash
rea recover-protobuf-descriptors /absolute/path/App.Client.dll --json
```

See [protobuf descriptors](../guides/managed/protobuf-descriptors.md).

List a managed assembly's enums, the enum constants its calls pass, and its
GUID literals:

```bash
rea inventory-managed-features /absolute/path/App.exe --json
```

See [feature inventory](../guides/managed/feature-inventory.md).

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

Project Go or Rust dependency Evidence as CycloneDX. Use `--detail complete`
to save the full record the view needs, even for a large dependency list.

Use a fresh directory for each export. A failed command can still emit a JSON
error. Check each exit status with `&&` and publish `sbom.cdx.json` only
after `jq` finds a CycloneDX document.

```bash
rea inspect-go-binary /absolute/path/to/program --detail complete --json > go-evidence.json &&
  rea inspect-analysis-view \
    '{"source":{"kind":"evidence-file","path":"go-evidence.json"},"view":{"kind":"cyclonedx"}}' \
    --json > projection.json &&
  jq -e '.normalized_result.document | select(.bomFormat == "CycloneDX")' projection.json > sbom.tmp &&
  mv sbom.tmp sbom.cdx.json
```

See [CycloneDX dependencies](../guides/native/cyclonedx-view.md).

Inspect a Godot PCK without running the game:

```sh
rea inspect-artifact game.pck --detail summary --evidence_output evidence.json --json
rea extract-artifact game.pck --json
```

Formats 1, 2, 3 and 4 retain header, directory and integrity facts. Compact delivery
keeps complete Evidence in the requested bundle. See [Godot PCK](../godot-pck.md)
for embedded packs, batch queries and unknown encrypted coverage.

Inspect a UnityFS AssetBundle without running Unity:

```sh
rea inspect-artifact content.bundle --detail summary --evidence_output evidence.json --json
rea extract-artifact content.bundle --json
```

Format versions 6 through 8 retain header, block and directory facts with
none/LZ4/LZ4HC block decompression. See [UnityFS](../unityfs.md) for encryption
and LZMA coverage boundaries.

Inspect a WeChat mini-program package without WeChat or an unpacker:

```sh
rea inspect-artifact app.wxapkg --detail summary --evidence_output evidence.json --json
rea extract-artifact app.wxapkg --json
```

Plaintext packages retain header, table and member facts with verbatim member
bytes. `V1MMWX` packages are detected as encrypted coverage and refused on
extraction. See [wxapkg](../wxapkg.md) for layout and coverage boundaries.

Inspect an ESP32-family app or bootloader image without esptool:

```sh
rea inspect-artifact firmware.bin --json
rea extract-artifact firmware.bin --json
```

The inventory lists each segment with its ESP-IDF load classification, the
checksum and SHA-256 results, the descriptor and any Secure Boot v2 signature
blocks. An ESP8266 image shares the ESP32 magic and is never detected; name
the chip to read its header, segments and checksum:

```sh
rea inspect-artifact 0x00000.bin --target-format esp8266-image --json
rea extract-artifact 0x00000.bin --target-format esp8266-image --json
```

See [ESP images](../esp-image.md) for recognition, coverage and refusals.

Inspect an ESP flash dump, or one read from a flash address other than 0:

```sh
rea inspect-artifact flash.bin --json
rea inspect-artifact dump.bin --target-format esp-flash-image --flash-offset 0x1000 --json
rea extract-artifact flash.bin --json
```

The inventory lists the bootloader, the partition table and each partition,
with ESP image facts for app partitions and the OTA records. See
[ESP flash images](../esp-flash-image.md) for table location, inputs and limits.

Inspect a Node.js SEA carrier without running it:

```sh
rea inspect-artifact ./application --json
rea extract-artifact ./application --json
```

See [Node.js SEA](../node-sea.md) for supported layouts, script and asset paths,
fuse observations, and the real-fixture verification lane.

Inventory and extract Intel HEX or S-record regions:

```sh
rea inspect-artifact ./firmware.hex --json
rea extract-artifact ./firmware.hex --json
```

See [Intel HEX and S-record images](../hex-records.md) for recognition, region
names, metadata and limits.

Inspect and extract stored U-Boot legacy uImage payloads and components:

```sh
rea inspect-artifact ./firmware.bin --detail summary --evidence_output firmware.json --json
rea extract-artifact ./firmware.bin --json
```

See [U-Boot uImage](../uimage.md) for verified CRCs, physical component ranges,
unknown names, resource limits and retained views. Compressed bytes stay stored.

Inspect a macOS flat installer package without `pkgutil` or installer
execution:

```sh
rea inspect-artifact installer.pkg --detail summary --evidence_output evidence.json --json
rea extract-artifact installer.pkg --json
```

The portable XAR reader reports header and TOC facts, Distribution/PackageInfo
fields, gzip cpio Scripts and Payload members, and named refusals for pbzx
payloads or truncated archives. XAR signatures are not verified. See
[macOS flat installer packages](../macos-pkg.md).

Inspect an Android A/B OTA `payload.bin` (CrAU v2) without applying the update:

```sh
rea inspect-artifact ./payload.bin --detail summary --evidence_output payload.json --json
rea extract-artifact ./payload.bin --json
```

See [Android OTA update payloads](../guides/firmware/android-ota-payload.md) for manifest
facts, signature counting, REPLACE/ZERO reconstruction and delta limits.

Inventory an Android sparse image and expand it to one raw partition image
without `simg2img`:

```sh
rea inspect-artifact ./system.img --json
rea extract-artifact ./system.img --json
```

See [Android sparse images](../guides/firmware/android-sparse-image.md) for chunk
facts, DONT_CARE handling, unverified checksums and the expansion allowance.

Inventory the volumes of a UBI image or NAND dump and reassemble each one:

```sh
rea inspect-artifact ./nand.ubi --detail summary --evidence_output nand.json --json
rea extract-artifact ./nand.ubi --json
```

See [UBI images](../guides/firmware/ubi-images.md) for eraseblock layout, the volume
table, LEB reassembly and missing-LEB refusals.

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
archive inventory, run `rea inspect-artifact <path> --json` to get it without
writing an extracted tree.

Inventory and extract UF2 or DfuSe regions:

```sh
rea inspect-artifact ./firmware.uf2 --json
rea extract-artifact ./firmware.dfu --json
```

See [UF2 and DfuSe images](../uf2-dfuse.md) for recognition, families, numbering,
the DfuSe suffix CRC and limits.

Inventory and extract U-Boot FIT images:

```sh
rea inspect-artifact ./boot.itb --json
rea extract-artifact ./boot.itb --json
```

See [U-Boot FIT images](../fit-images.md) for recognition, data sources, hashes
and limits.

Inspect and extract an Android boot or vendor_boot image:

```sh
rea inspect-artifact ./boot.img --detail summary --evidence_output boot.json --json
rea extract-artifact ./vendor_boot.img --json
```

See [Android boot images](../android-boot-image.md) for header versions 0 through
4, vendor ramdisk table entries, stored compression, and the unverified AVB
footer. `ANDROID!` does not record boot versus init_boot versus recovery.

Inspect a standalone Android Verified Boot vbmeta image:

```sh
rea inspect-artifact ./vbmeta.img --json
rea extract-artifact ./vbmeta.img --json
```

See [Android Verified Boot vbmeta images](../guides/firmware/android-vbmeta.md)
for the header, descriptors, stored public key, and the fact that nothing is
verified.

Standalone `dtbo.img` partition tables (`0xd7b7ab1e`) can also be inspected
and extracted with `inspect-artifact` and `extract-artifact`; see [Android DTBO partition images](../android-dtbo.md).

Inventory and extract an ISO 9660 disc image without mounting it:

```sh
rea inspect-artifact ./installer.iso --detail summary --evidence_output installer.json --json
rea extract-artifact ./installer.iso --json
```

See [ISO 9660 disc images](../guides/firmware/iso9660-images.md) for volume facts, Joliet
names, multi-extent and interleaved files, and what is not decoded.

Inventory and extract a Nintendo Switch NSO module or NRO executable:

```sh
rea inspect-artifact ./main.nso --json
rea extract-artifact ./main.nso --json
```

See [Switch executables](../guides/firmware/switch-executables.md) for header facts, segment
hashes, LZ4 decompression limits and NRO assets.

Inventory and extract a uClinux bFLT flat executable:

```sh
rea inspect-artifact ./busybox.bflt --detail summary --evidence_output busybox.json --json
rea extract-artifact ./busybox.bflt --json
```

See [uClinux bFLT flat executables](../bflt-executables.md) for header facts,
segments, gzip and gzdata bodies, and the limitations kept beside the facts.

Inventory and extract an AmigaOS Hunk load file or object file:

```sh
rea inspect-artifact ./program.hunk --json
rea extract-artifact ./program.hunk --json
```

See [Amiga Hunk executables](../guides/native/amiga-hunk-executables.md) for
hunk memory flags, relocation counts, and opening an extracted code hunk as
raw big-endian m68k.

Inventory and extract a Linux romfs filesystem image without mounting it:

```sh
rea inspect-artifact ./rootfs.romfs --detail summary --evidence_output rootfs.json --json
rea extract-artifact ./rootfs.romfs --json
```

See [Linux romfs images](../guides/firmware/romfs-images.md) for superblock and
header checksum verification, symlink handling, special-node omissions, and
traversal bounds.

Inventory and extract a Game Boy, Game Boy Color or Game Boy Advance ROM:

```sh
rea inspect-artifact ./game.gb --detail summary --evidence_output gameboy-evidence.json --json
rea extract-artifact ./game.gba --json
```

See [Game Boy ROMs](../guides/firmware/game-boy-roms.md) and
[Game Boy Advance ROMs](../guides/firmware/gba-roms.md) for the header facts,
checksums, logo match, and the limitations kept beside them.

Inventory and extract a Nintendo DS ROM's CPU binaries, overlays, and files:

```sh
rea inspect-artifact ./game.nds --detail summary --evidence_output nds-evidence.json --json
rea extract-artifact ./game.nds --json
```

See [Nintendo DS ROMs](../guides/firmware/nds-roms.md) for header detection, member paths,
checksum and range limitations, and what is not decoded.

Inventory and extract a Sega Mega Drive or Genesis ROM, including an SMD dump:

```sh
rea inspect-artifact ./game.bin --detail summary --evidence_output megadrive-evidence.json --json
rea extract-artifact ./game.smd --json
```

See [Sega Mega Drive ROMs](../guides/firmware/mega-drive-roms.md) for the vector
table, checksum, SMD de-interleave, and the raw m68k hand-off.
Inventory and extract a Nintendo 64 ROM. z64, v64 and n64 dumps all yield a
big-endian `program.z64`:

```sh
rea inspect-artifact ./game.z64 --detail summary --evidence_output n64-evidence.json --json
rea extract-artifact ./game.z64 --json
```

See [Nintendo 64 ROMs](../guides/firmware/n64-roms.md) for byte order, the
cartridge header, the CIC variant, the CRC pair and the fixed 64 MiB ceiling.

Inventory and extract a Lua precompiled chunk (`luac` output for Lua 5.1 to
5.4). Each function prototype's instruction array is one member:

```sh
rea inspect-artifact ./game.luac --detail summary --evidence_output lua-evidence.json --json
rea extract-artifact ./game.luac --json
```

See [Lua precompiled chunks](../guides/artifacts/lua-bytecode.md) for header
facts, member paths, limitations and the fixed ceilings.

Inventory and extract a PlayStation executable (PS-X EXE):

```sh
rea inspect-artifact ./SLUS_000.01 --detail summary --evidence_output psx-evidence.json --json
rea extract-artifact ./SLUS_000.01 --json
```

See [PlayStation executables](../guides/firmware/psx-exe.md) for the header
fields, the region marker, and the size check against the declared text.

Inventory and extract a Qualcomm MBN boot image or an ELF image with a hash segment:

```sh
rea inspect-artifact ./sbl1.mbn --json
rea extract-artifact ./sbl1.mbn --json
```

See [Qualcomm MBN images](../guides/firmware/qualcomm-mbn-images.md) for header
recognition, regions, hash segments and what is not verified.

Inventory and extract an Image4 firmware container:

```sh
rea inspect-artifact ./kernelcache.im4p --json
rea extract-artifact ./kernelcache.im4p --json
```

See [Image4 containers](../guides/apple/image4-containers.md) for IM4P, IM4M
and IMG4 facts, keybag reporting, and what is not decrypted.

Inventory and extract a Classic Mac OS PEF (`Joy!peff`) container:

```sh
rea inspect-artifact ./ClassicApp.pef --json
rea extract-artifact ./ClassicApp.pef --json
```

See [Classic Mac OS PEF containers](../guides/apple/pef-containers.md) for
container header fields, section tables, CFM imports and exports, and stored
section extraction.

Inventory a MetaTrader 4 or 5 compiled program and extract its stored ranges:

```sh
rea inspect-artifact ./Expert.ex5 --json
rea extract-artifact ./Indicator.ex4 --json
```

See [MetaTrader compiled programs](../guides/artifacts/mql-programs.md) for
header facts, properties, resources and what is not decoded.

Inventory and extract an MCUboot (`0x96f3b83d`) firmware image:

```sh
rea inspect-artifact ./zephyr.signed.bin --json
rea extract-artifact ./zephyr.signed.bin --json
```

See [MCUboot images](../guides/firmware/mcuboot-images.md) for header and TLV
fields, plaintext digest checks, encrypted payload handling and raw-binary
hand-off.

Inspect local model declarations without loading weights:

```bash
rea inspect-model-artifact /absolute/path/model.gguf --json
rea inspect-model-artifact /absolute/path/model.safetensors --hash full --json
```

Default hashing reads only headers and leaves full-file identity unknown.
`--hash full` streams the complete file for SHA-256. Both modes record typed metadata,
original tensor declarations and derived totals. For a large tensor directory,
`--detail complete` delivers all tensor rows inline regardless of hash mode.
MCP summaries retain complete Evidence for filtered metadata, tensor and
type-total pages. For a CLI summary and saved bundle, use
`--detail summary --evidence_output FILE`. See [model files](../model-artifacts.md).

Inspect Unity IL2CPP metadata names without Unity or a disassembler:

```bash
rea inspect-il2cpp-metadata /absolute/path/global-metadata.dat --json
```

The command decodes a version 24, 27, 29, 31 or 39 `global-metadata.dat` and reports assembly
images, type, method and member names, string literals, index ranges, header
sections and SHA-256. With `--binary PATH` it also reads the matching
`GameAssembly.dylib`, `GameAssembly.dll` or `libil2cpp.so` (never runs it) and
links each method to its code address; `--generic-instances` adds generic
method instances and `--ghidra-seeds PATH` then writes Ghidra function seeds. It does not decrypt metadata. MCP defaults to compact counts
with retained Evidence; query indexed rows with filters, batch indices and
selected fields. Large CLI results can exceed the
[agent result budget](../reference/limits-and-recovery.md#agent-result-budget).
Use `--detail complete` for all decoded rows inline.
`--detail summary --evidence_output FILE` exports the full result to a new file
and returns a compact overview. See [IL2CPP metadata](../il2cpp-metadata.md).

Inspect an embedded cargo-auditable Rust dependency list without installing
Rust or configuring a disassembler:

```bash
rea inspect-rust-binary /absolute/path/to/program --json
rea inspect-uniffi-library /absolute/path/to/engine.dll --json
```

The same workflow reports package names, versions, sources, the root package,
dependency edges, and the section's file range. A missing `.dep-v0` section is
null metadata, not proof that the binary has no dependencies. See
[Rust binaries](../rust-binaries.md).

Inspect a PE Authenticode certificate table without executing the image or
verifying signatures:

```bash
rea inspect-pe-certificates /absolute/path/to/application.exe --json
```

The workflow reports `WIN_CERTIFICATE` entries and, for PKCS#7 signedData,
embedded X.509 serial, issuer, subject, and validity fields. A missing security
directory is observed absence of that table. See
[PE Authenticode certificate tables](../pe-certificates.md).

Inspect PE import and delay-load tables without executing the image:

```bash
rea inspect-pe-imports /absolute/path/to/application.exe --json
```

The workflow reports DLL names, named and ordinal functions, delay-load
descriptors, and a pefile-compatible import hash of the standard import table.
A missing import directory is observed absence of that table. See
[PE import and delay-load tables](../pe-imports.md).

Inspect a Windows Shell Link (`.lnk`) without resolving or executing the
target:

```bash
rea inspect-windows-shortcut /absolute/path/to/shortcut.lnk --json
```

The workflow reports header flags and FILETIMEs, IDList items, LinkInfo volume
and network names, StringData arguments and icon location, ExtraData blocks
including Tracker droid facts labelled derived, and derived observations such
as argument length and a minimized ShowCommand. See
[Windows Shell Link shortcuts](../guides/native/windows-shortcut.md).

Inspect a Windows Prefetch (`.pf`) header without executing the recorded
program:

```bash
rea inspect-artifact /absolute/path/to/GOOGLE.EXE-1A2B3C4D.pf --json
```

The workflow reports the executable name and its hash, the declared size beside
the observed size, the recorded run count and whether a last-run timestamp is
present. It reads the v17 and v23 fixed headers; MAM-compressed containers are
identified but not decoded, and the timestamp value, volumes and read-ahead
lists stay unknown. See [Windows Prefetch files](../guides/native/windows-prefetch.md).

Inspect ELF PT_NOTE and SHT_NOTE tables without executing the image:

```bash
rea inspect-elf-notes /absolute/path/to/program --json
```

The workflow reports note owners, types, descriptor hashes, and supported
GNU, Linux CORE, Android, and FDO metadata fields. A missing note table is
observed absence of those declarations. See [ELF note tables](../elf-notes.md).

Inspect DWARF compile units without executing the image:

```bash
rea inspect-dwarf-units /absolute/path/to/program --json
```

The workflow reads DWARF 2 through 5 unit headers and the unit DIE from an
ELF, Mach-O, or PE file, including compressed ELF debug sections. Rows report
the source file, compilation directory, producer, language, and `dwo_name`.
`offset` and `limit` page the units. Absent `.debug_info` describes this file
only, and a declared section that could not be decoded is partial coverage. Pass `--architecture` for a universal Mach-O. A `.dSYM` bundle is not
opened; pass the DWARF file inside it. See
[DWARF compile units](../guides/native/dwarf-units.md).

Identify a Nim, Zig, GHC, OCaml, D or Fortran toolchain, including in a stripped image:

```bash
rea identify-native-toolchain /absolute/path/to/program --json
```

The workflow lists each observed runtime symbol, message, mangled name, path
and producer marker with its file offset and section, and derives the verdict
from those markers only. Conflicting, too few or no markers are unknown. A
version is reported only when a marker states it. `--max-scan-bytes` bounds
the bytes searched, `--max-version-bytes` bounds the stated versions kept, and
`coverage` reports what was examined and which limit stopped it. See
[native toolchain identification](../guides/native/native-toolchain.md).

Inspect ELF separate debug-file linkage without executing the image:

```bash
rea inspect-elf-debug-link /absolute/path/to/program --json
rea inspect-elf-debug-link /absolute/path/to/program --candidate-path /absolute/path/to/program.debug --json
```

The workflow reports `.gnu_debuglink` name and CRC32, `.gnu_debugaltlink`
name and build-id, the GNU build-id, conventional lookup path strings, and
`.gnu_debugdata` presence, offset, and size. Lookup paths are not opened. An
optional candidate is verified by CRC32 and build-id equality. A missing
section is observed absence only when section names are complete. See
[ELF debug files](../guides/native/elf-debug-link.md).

Inspect ELF needed libraries and required symbol versions without executing
the image or invoking the dynamic loader:

```bash
rea inspect-elf-dependencies /absolute/path/to/program --json
```

The fields, coverage rules and delivery options are documented in
[ELF dynamic dependencies](../elf-dependencies.md).

List ELF and Mach-O initializer and finalizer functions without executing the
image:

```bash
rea inspect-native-initializers /absolute/path/to/program --json
```

The workflow reports `DT_INIT`, init/fini arrays, legacy `.ctors`/`.dtors`, and
Mach-O `__mod_init_func`, `__init_offsets` and `__mod_term_func` entries with
their resolved targets. Universal Mach-O files need `--architecture`. See
[ELF and Mach-O initializer functions](../guides/native/native-initializers.md).

Inspect ELF unwind function ranges without executing the image:

```bash
rea inspect-elf-unwind-ranges /absolute/path/to/program --json
```

The workflow reports FDE start, end, and size, the containing section, an exact
symbol name when one exists, CIE identity, LSDA, and personality. Coverage
counts ranges that match a symbol, ranges without a symbol, and whether the
`.eh_frame_hdr` search table agrees with the decoded FDEs. `.debug_frame` is
reported present, absent, or incomplete and is not decoded. A missing unwind table is
observed absence of those declarations. See
[ELF unwind function ranges](../guides/native/elf-unwind-ranges.md).

List Mach-O function starts and data-in-code entries without executing the
image:

```bash
rea inspect-macho-function-starts /absolute/path/to/program --json
```

The workflow reports `LC_FUNCTION_STARTS` VM addresses and `LC_DATA_IN_CODE`
entries (offset, length, kind, and the owning start). Universal Mach-O files
need `--architecture`. Counts cover every entry. See
[Mach-O function starts and data in code](../guides/native/macho-function-starts.md).

Inspect an Apple `.ips` crash report without executing a target:

```bash
rea inspect-apple-ips /absolute/path/to/report.ips --json
```

The workflow reports first-line metadata, process/exception/termination facts,
threads, usedImages, lossless integer registers, and documented crash classes
when `bug_type` is `"309"`. Other DiagnosticReports types return no crash
result. See [Apple IPS crash reports](../apple-ips.md).
Inspect Linux kernel module metadata without executing the module or requiring
`modinfo`:

```bash
rea inspect-kernel-module /absolute/path/to/module.ko --json
```

The workflow reports ordered `.modinfo` keys (duplicate `alias` and `parm`
entries preserved), `__versions` and `CONFIG_EXTENDED_MODVERSIONS`
(`__version_ext_names` and `__version_ext_crcs`) symbol CRCs, presence of
`.gnu.linkonce.this_module` and `__ksymtab*` sections, decoded
__ksymtab_strings and raw __kcrctab / __kcrctab_gpl section ranges and digests, observed
`.init.text` and `.exit.text` sizes, and an appended signature trailer.
`struct module` is not decoded, `struct kernel_symbol` PREL32/pointer relocations
are not resolved, and the signature is not validated. Other ELF types are not
applicable. gzip, xz, and zstd containers are unsupported and name
`external_decompression` as the next probe: decompress with an external
utility, then inspect the decompressed file. See
[Linux kernel modules](../kernel-modules.md).

Read a Linux kernel image's version banner and embedded `CONFIG_IKCONFIG`
build config without executing it:

```bash
rea inspect-kernel-build-config /absolute/path/to/vmlinux --json
rea inspect-kernel-build-config /absolute/path/to/bzImage --name CONFIG_MODULE_SIG --json
```

The workflow reports the banner version, builder, and compiler, the config
option count, and paged `CONFIG_*` entries (`y`, `m`, strings, numbers, and
`not_set`). An `IKCFG_ST` string counts as a config only when a valid gzip
member follows it and `IKCFG_ED` follows that member. A gzip bzImage payload
is inflated and searched; other payload codecs are unsupported and name
`external_decompression` as the next probe. See
[Linux kernel build config](../guides/native/kernel-build-config.md).

Inspect a CPython 3.7–3.15 `.pyc` header and nested marshal code objects
without executing bytecode or installing Python:

```bash
rea inspect-python-pyc /absolute/path/to/module.pyc --json
```

The workflow reports the pinned CPython version for the magic, PEP 552 hash or
mtime/size fields, nested function names, and bytecode SHA-256. Bytecode is
not decompiled. See [CPython pyc inspection](../python-pyc.md).

Inspect a Python wheel (`.whl`) without installing it, importing it or
contacting a package index:

```bash
rea inspect-python-wheel /absolute/path/to/demo_pkg-1.2.3-py3-none-any.whl --json
```

The workflow reports the file name's tags, `METADATA` and `WHEEL` fields,
declared entry points, and a ZIP contents inventory in which each member is
compared with its `RECORD` digest. A member that does not match is reported in
the result, not as a failure. See [Python wheel inspection](../guides/artifacts/python-wheel.md).

Inspect a local Debian `.deb` without installing it or running maintainer
scripts:

```bash
rea inspect-deb-package /absolute/path/to/hello_2.03-1_all.deb --json
```

The workflow reports the ar members, control identity and parsed
relationships, which maintainer scripts are present, and a bounded data.tar
inventory. gzip, zstd, xz, and uncompressed members are decoded; bzip2 and
lzma are unsupported. See [Debian package inspection](../deb-package.md).

Inspect an Erlang BEAM file without executing bytecode:

```bash
rea inspect-erlang-beam /absolute/path/to/app.beam --json
```

The workflow reports IFF chunk names, atom tables, exports, imports, lambdas,
and the Code chunk header. Missing optional tables stay null. See
[Erlang BEAM files](../erlang-beam.md).

Inspect a Maven POM or Gradle module-metadata file without running Maven or
Gradle, resolving a tree, or contacting a repository:

```bash
rea inspect-maven-gradle-metadata /absolute/path/to/pom.xml --json
rea inspect-maven-gradle-metadata /absolute/path/to/demo-1.2.3.module --json
```

The workflow reports coordinates as spelled, dependency and
dependencyManagement rows, BOM or platform notes, Gradle variants, and
unresolved property or parent references. See
[Maven POM and Gradle module metadata](../maven-gradle-metadata.md).

Inspect a NuGet `.nupkg` without restoring the package or contacting a feed:

```bash
rea inspect-nuget-nupkg /absolute/path/to/Demo.Package.1.2.3.nupkg --json
```

The workflow reports package identity, license and repository fields as present,
dependency groups with version ranges, and a ZIP contents inventory with
path-derived folder roles. Missing or malformed `.nuspec` members still return
the inventory with limitations. See [NuGet packages](../guides/managed/nuget-nupkg.md).

Inspect a VS Code `.vsix` without installing the extension or contacting a
marketplace:

```bash
rea inspect-vsix-package /absolute/path/to/demo.hello-1.2.3.vsix --json
```

The workflow reports identity from `extension.vsixmanifest` and
`extension/package.json`, engine range, activation events, a contributes
summary, hashed native/wasm/executable members, and a ZIP contents inventory.
Missing or malformed manifests still return the inventory with limitations.
See [VS Code extension packages](../guides/managed/vsix-package.md).

Inspect an OCI image-layout directory without unpacking a tar, decompressing
layers, or contacting a registry:

```bash
rea inspect-oci-image-layout /absolute/path/to/busybox.oci --json
```

The workflow reports layout version, index entries, image config facts, layers,
and streamed digest verification of present referenced blobs. Missing blobs,
digest mismatches, and similar defects are findings. Env values are kept
unless `--no-include-env-values` is selected. Directory form only. See
[OCI image layouts](../guides/artifacts/oci-image-layout.md).

Scan a local file with YARA rule files you supply, using the installed `yara`
command or YARA-X's `yr`:

```bash
rea inspect-yara-matches /absolute/path/to/sample.bin \
  --rule-paths /absolute/path/to/packers.yar --json
```

The workflow reports matching rules with tags, metadata and string match
offsets, bound to the SHA-256 of the file and of each rule file. REA uses
`REA_YARA_COMMAND` when set, else `yara` on `PATH`, else `yr` on `PATH`
(`brew install yara-x` on macOS). A rule that does not compile is an input
error naming its file. See [YARA rule matches](../guides/native/yara-matches.md).

Complete `rea decompile --json` Evidence can be saved and inspected through
`inspect-analysis-view` with an inline source and
`view: {kind: "native", facet: "pseudocode", offset: 0, limit: 20000}`.
The projection reads that saved observation without starting a provider;
offsets/limits count UTF-16 code units. A summary view preserves the original
selector and distinguishes null from empty text. The MCP tool additionally
supports `detail: "summary"` on its first call to retain the complete source
without returning the body inline; see [native investigation](../guides/native/native-investigation.md).

Configure [Hopper or Ghidra](installation.md#hopper), the
[IDA adapter](../providers/ida-provider.md), or [Kuna](../kuna-provider.md) before analyzing a
native target. Substitute
your target, search text and function name or address in these examples:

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
overwriting an existing file. Page that bundle without reanalysis by naming it
as an `inspect-analysis-view` source, selecting the summary's
`normalized_result.parent_evidence_id` when the bundle holds several records:
`{"source": {"kind": "evidence-file", "path": "/absolute/path/dossier.json", "evidence_id": "ev_…"}, "view": {"kind": "native", "facet": "pseudocode", "offset": 0, "limit": 4096}}`.
MCP `analyze_function` defaults to the same summary and retains the complete
dossier in the session for `inspect_analysis_view`.

Run `rea --help` or a command's `--help` for arguments and output options.
The [generated catalog](../reference/mcp-contracts.md#generated-catalog) lists all CLI commands and MCP
tools. Provider-specific target support is described in the
[native guide](../guides/native/native-investigation.md), [DOS guide](../providers/ghidra-dos.md),
[raw binary guide](../providers/raw-binary.md), [GameCube DOL guide](../ghidra-dol.md), and
[Windows Ghidra guide](../providers/windows-ghidra-p0.md).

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
For Hopper, Ghidra, IDA, JADX, and Kuna, run
`rea doctor --provider ID --json` to diagnose the selected engine;
`--provider desktop_build` checks the desktop application build host instead of
an analysis engine. Other adapters,
such as `pwntools-elf`, report their configuration requirements directly and are
not accepted by `doctor --provider`. See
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

`rea environment-serve <manifest.json> --evidence <capture.json>
[--replay-only] [--host H] [--port N]` serves an environment manifest
projected by `inspect-analysis-view` as an agent environment: an MCP server at
`/mcp`, the environment card at `/.well-known/agent-env.json`, and a
`/agentenv` data plane. The manifest's `parent_evidence_id` must equal the
evidence file's `evidence_id`; otherwise the command refuses with
`invalid_request` before binding. Before binding it derives the
`environment-state` view of the capture with the manifest's `template_rules`,
as `inspect-analysis-view` would, and serves from it: read tools whose views
are state-backed answer from a live state, write tools are served only where
the capture's later reads confirmed their effect, and
`/agentenv` serves `data/reset`, `data/add` and `data/get`. When the state
cannot be derived, or its catalog exceeds the discovery reservation, it logs a
warning with the error code and message and serves replay; `--replay-only` serves replay without deriving. In replay every
manifest tool replays the retained capture records it cites and `/agentenv`
answers every method with JSON-RPC `-32601`. The stopped document's `state`
member is `{"served": true, "evidence_id": …}`,
`{"served": false, "reason": "replay-only"}` or
`{"served": false, "reason": "unavailable", "code": …, "message": …}`; see
[serve from the state](../agent-environments.md#serve-from-the-state).

```sh
rea environment-serve manifest.json --evidence capture.json --port 8765
```

`--host` and `--port` resolve like `rea mcp --http`: flags, then `MCP_HOST` and
`MCP_PORT`, then `127.0.0.1` and an ephemeral port. A non-loopback bind requires
`MCP_ALLOWED_HOSTS` with the same hostname rules and Host/Origin gates as above.
`environment-serve` uses this environment setting; `--allowed-hosts` belongs to
`rea mcp --http`. For example:

```sh
MCP_ALLOWED_HOSTS=127.0.0.1,rea.lan rea environment-serve manifest.json --evidence capture.json --host 0.0.0.0
```

`ENVIRONMENT_NAME` renames
the served environment; set but blank, it is refused as `configuration_invalid`
like a blank `MCP_HOST`. The admitted client URL is written to stderr as one JSON log line
(`"msg":"MCP transport listening"`). See
[agent environments](../agent-environments.md) for what the state and replay
return and do not establish.

## Build an environment bundle

`rea environment-build <capture> [dir] [--name <name>] [--template-rule <rule> ...]
[--format-rules-only] [--package-tarball <path>] [--capture-timeout-ms <ms>] [--dry-run]` builds the bundle
`environment-export` writes from one recorded capture: a `.har` file, which it
inspects as `inspect-web-network-capture` does, or capture Evidence JSON from
`inspect-web-network-capture` (HAR) or `capture-browser-scenario`. It projects
the environment manifest from the in-memory Evidence with the opt-in rules
`after-uid-literal`, `opaque-token`, `sibling-variance` and `prefix-variance`
unless `--template-rule` or `--format-rules-only` selects others, prepares the
state, and writes the bundle; every file is byte-identical to the three-step
path's when that path lists the same rules in the views' order and exports
under the build's name. A loopback or IP-literal capture is named after its file unless `--name`
is given. It prints one JSON report: the capture and manifest identities, the
state, a `coverage` summary of which tools answer from the state, which replay
and why each write is withheld with a hint, the files, warnings and the next
command. `--dry-run` writes nothing and may omit the directory.

```sh
rea environment-build grafana.har ./grafana --json
```

See [agent environments](../agent-environments.md#build-a-bundle-in-one-step)
for the report, the hints and what the bundle ships.

## Export an environment bundle

`rea environment-export <manifest.json> --evidence <capture.json> <dir>
[--package-tarball <path>] [--name <override>]` writes the same manifest and
capture pair as a bundle folder the agentenv framework runs with
`agent-env run <dir>`. It reads each file once, authenticates and cross-checks
the pair with the same checks as `environment-serve`, checks the bundle name,
then prepares the state under that name as the bundle's server will at startup
to predict what the bundle serves (replay when the state is unavailable),
copies the bytes it authenticated, refuses to write into a directory that
exists and is not empty, and never overwrites a file.

```sh
rea environment-export manifest.json --evidence capture.json ./grafana-example --json
```

The folder holds a `README.md` with the bundle's provenance, an env folder
`envs/<name>/` with a `Dockerfile` that installs this exact `rea-agents`
version and serves the copied `manifest.json` and `evidence.json` (written
with mode `0600` on POSIX; Windows retains inherited ACLs) with
`environment-serve` (from the state by default), a Python verifier under
`artifacts/check_<name>/` that checks the served tool count and one served
answer, and the smoke task `tasks/smoke.json`. `--package-tarball` copies a packed `rea-agents`
tarball into the env folder and installs it instead of the registry package,
which is how the hosted lane proves a checkout rather than a release. `--name`
replaces the manifest's kebab-case name as the env folder and env id; a device
name Windows reserves (`con`, `nul`, `com1` and the like) is refused. The
command prints one JSON document listing the written files with their sizes,
the pinned package source, the served `tool_count`, and `state` in the shape
of the serve command's stopped document. See
[agent environments](../agent-environments.md#export-a-bundle) for the folder
layout and what the smoke task checks.

`rea environment-export` prints the written files and exits `0` on success.
Input-pair refusals, an occupied destination, a missing package tarball, and
invalid labels fail before writing output. Host permission failures identify
whether reading or writing was denied and retain the affected path.

A failure during writing, before the bundle is published, attempts to remove
the partial folder. When that removal is verified the destination can be
retried; when it cannot be verified the error reports the incomplete cleanup,
and the destination must be inspected before retrying because a non-empty
destination is refused. When one file caused the failure, the diagnostic
names that file. A folder-sync failure can report only its cause.

If `details.partial_observation.kind` is `environment-bundle-publication`, the
bundle was already published. Its `directory` and `files` record the committed
output, even when a later identity check or cleanup failed. Inspect that bundle
and resolve the reported failure before using or replacing it; the receipt is
not an instruction to delete published output. Cleanup resources remain a
separate obligation.

## Compare an environment with its application

`rea environment-compare <manifest.json> --evidence <capture.json> --probe <probe.json> [--probe <probe.json> ...]`
compares the environment the pair serves with probe captures of the application it came from. Each probe is capture
Evidence of one call sequence recorded against the application after a reset; the environment's state is reset before
each probe, every request to the application's origin is answered as the served environment answers it, and the
answer is compared with the application's after ids are mapped and clocks and generated values are normalised. The command reads files only and
makes no network call. It prints the report and exits `0`, or prints a structured `invalid_request` error and exits `1`
for the same pair refusals as `environment-serve`, a probe that is not capture Evidence, or a browser probe captured
without response bodies, or without the request bodies its writes need. See
[agent environments](../agent-environments.md#measure-fidelity-against-the-application) for the report.

```sh
rea environment-compare manifest.json --evidence capture.json --probe probe.json --json
```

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
`--command`/`-c` options accept spaced and equals forms. Values must be nonempty; a following flag does not satisfy a spaced option's
missing value.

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

Parse YAML before comparing filtered values. Selecting only `value` can
produce a double-quoted string with `\n` escapes where selecting
`setting,value` shows the same text as an indented block. Both preserve
the leading spaces on the first line.

If a configured path looks right but fails an exact comparison, check
for an invisible leading U+FEFF. REA preserves it as part of the selected
string. To check the first character of the effective path, run this
command with `jq` in the same shell where the comparison failed.

```sh
rea config --get GHIDRA_INSTALL_DIR --json --filter-output value | jq 'explode[0]'
```

A leading U+FEFF prints `65279`. A path starting with `/` prints `47`.
Correct the setting at its source if the prefix was unintended.

To reproduce the `65279` result in a POSIX shell, the following example
supplies a sample path with U+FEFF. It overrides the saved setting for
this command only.

```sh
GHIDRA_INSTALL_DIR="$(printf '\357\273\277/opt/ghidra')" \
  rea config --get GHIDRA_INSTALL_DIR --json --filter-output value | jq 'explode[0]'
```

Use `--json` to stream the result without TOON staging or to save it for a
JSON consumer. Valued output flags (`--format`, `--filter-output`,
`--token-limit`, `--token-offset`) accept `--flag value` or `--flag=value`; a
missing value fails with `MISSING_OUTPUT_VALUE` before the command runs.
Malformed format values and invalid token bounds fail with `INVALID_OUTPUT_VALUE`
before command execution. These errors use YAML or JSONL when selected and
JSON otherwise.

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

When a successful TOON command selects a single string, requesting a
token window can change how that string is quoted even if all the text
fits. Compare these two commands in a POSIX shell.

```sh
GHIDRA_INSTALL_DIR=42 rea config --get GHIDRA_INSTALL_DIR --format toon --filter-output value
GHIDRA_INSTALL_DIR=42 rea config --get GHIDRA_INSTALL_DIR --format toon --filter-output value --token-offset 0
```

The first prints `"42"`, a TOON string. The second prints the raw text
`42`, which a TOON decoder reads as a number. Omit both token window
flags when passing the selected string to a TOON decoder.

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
surrogates for the same UTF-8 reason. Use JSON or YAML to retain those values.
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
coverage, source coverage and completeness, command, and duration. A metadata
value of `null` means that the selected row collection did not provide that
fact; it does not mean complete coverage. The following line is the header.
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

When scripting a successful JSON object result, check that each requested
key exists. A missing key can still give exit status `0`. For example, run
these commands with `GHIDRA_INSTALL_DIR` unset in both the environment and
the user configuration.

```sh
rea config --get GHIDRA_INSTALL_DIR --json --filter-output value
rea config --get GHIDRA_INSTALL_DIR --json --filter-output values
rea config --get GHIDRA_INSTALL_DIR --json --filter-output setting,value
```

The first command prints `null` because the single selected field exists
and has no configured value. The extra `s` in the second selector names
a missing field, so the result is `{}`. The third command retains the
keys in `{"setting":"GHIDRA_INSTALL_DIR","value":null}`. Selecting
`setting,values` would leave only `setting` in that object.

Array selectors retain an array result: `rows[0].name` selects the first row,
and `rows[-1].name` selects the last. A slice excludes its end index;
`rows[1,]` selects from the second row onward, `rows[,2]` selects the first two,
and `rows[]` selects every row. `[index]` requires a finite integer. A doubled
opening bracket in a single index, such as `rows[[0]`, fails before the command
runs. An index outside the array selects no rows.

Check the selected fields as well as the array length. For example, with
at least one provider, these commands both succeed:

```sh
rea providers --json --filter-output 'capabilities[0].missing'
rea providers --json --filter-output 'capabilities[0,0].provider.id'
```

The first returns `{"capabilities":[{}]}` because the selected row lacks
the requested field. The second returns `{"capabilities":[]}` because
the slice selects no rows. To read the first provider ID, use
`capabilities[0].provider.id`.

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

Inspect an explicit local FDT blob without execution or an external tool. Supports
v16, v17 and later versions backwards compatible with v17.
Returns header, reservations, node/property tree, derived standard values and
selected phandle references. See [devicetree inspection](../devicetree.md) for
limits and retained-view pagination.

```bash
rea inspect-devicetree /artifacts/board.dtb --json
rea inspect-devicetree /artifacts/board.dtb --detail summary --evidence_output /artifacts/board-evidence.json --json
```

### PE TLS and load configuration

```sh
rea inspect-pe-load-config /absolute/path/to/application.exe --json
```

Reports TLS callbacks and size-covered load-config fields without execution.
Use `--max-callbacks` and `--max-file-bytes` to set read budgets. See
[PE TLS and load configuration](../pe-load-config.md).

### PE overlay

```sh
rea inspect-pe-overlay /absolute/path/to/application.exe --json
```

Reports where the PE image ends on disk and the bytes appended after it. A
certificate table inside that span is split from the other ranges. Use
`--max-file-bytes` to set the read budget. See [PE overlay](../guides/native/pe-overlay.md).

### Binary hardening

```sh
rea inspect-binary-hardening /absolute/path/to/program --json
```

Reports ELF, PE, and Mach-O hardening rows without execution. A missing import
is `unknown`, not `disabled`. Use `--max-file-bytes` to set the read budget. See
[binary hardening](../binary-hardening.md).

Bun standalone executables use the existing `inspect-artifact` and
`extract-artifact` commands to inventory and materialize embedded source,
sourcemaps and bytecode without running the executable. See
[Bun standalone executables](../bun-standalone.md) for layout coverage and limits.

### Release exposure

```sh
rea audit-release-exposure /absolute/path/to/MyApp.app --json
rea audit-release-exposure ./dist/MyApp.app --fail-on high --json
```

Reports what static analysis of a shipped `.app`, install directory, ASAR, or
executable recovers. `--fail-on high|medium|low` exits `3` when a completed
audit has an exposed check at that severity. Unknown and unassessed checks stay
in the report and do not change the exit status. See
[Release exposure](../release-exposure.md).
Deno compile executables use the same commands to inventory and materialize the
embedded virtual filesystem, remote modules, and recorded options. Inventory retains
embedded environment-file values and certificate bytes in local Evidence with their
counts and byte lengths, and extraction does not write them as files. The npm snapshot
length is reported and not decoded, and the executable is not run. See
[Deno compile executables](../deno-standalone.md).
