# Reconstruct source for one JVM class

Start with the exact `.class` file you want to understand. REA can show
what the compiler stored, including a method's original bytes. Its optional
Vineflower provider can also suggest Java source. Keep both results so you
can check a missing or surprising method against the class.

## Identify the input

If the class came from an archive, record the archive SHA-256, the chosen
entry and its SHA-256. For a multi-release JAR, record the intended Java
release and the actual stored path, including any `META-INF/versions/`
prefix. For nested archives, keep those details for each step. Class names
alone cannot distinguish two copies. Compare the extracted file's digest
with the entry digest before continuing.

A JAR can contain Android DEX instead of JVM classes. For an APK with
`classes.dex`, use the [Android workflow](../android/android-analysis.md).
An Android library can also contain a `classes.jar` with ordinary JVM classes.
Check the bytes of the member you selected.

### Find class files in a directory

`rea inspect-artifact ./classes --json` inventories a directory instead of
selecting a class. When a member is recognized as `jvm-class`,
`normalized_result.next_probes` includes `inspect_jvm_members` once, however
many classes the directory contains. The
[directory reader suggestion](../../reference/directory-identity.md#reader-suggestions)
names the reader, not a file.

```sh
rea inspect-artifact ./classes --detail complete --json |
  jq -r '.normalized_result.substeps[] | select(.operation == "inventory_artifact")
    | .evidence.normalized_result.occurrences[]
    | select(.artifact_format == "jvm-class") | .source_path // .logical_path'
```

Suppose this prints `sample/Example.class`. Inspect that member with:

```sh
rea inspect-jvm-members ./classes/sample/Example.class --table methods --json
```

The member path remains usable when the file name does not end in `.class`.
A class inside an archive is an occurrence of the archive; extract it first
as shown below. In MCP, open the standalone file with `open_binary`, then
call `inspect_jvm_members`.

### Recover one readable class from a JAR

A damaged class can stop a whole-JAR export. Keep the diagnostics and the
archive digest. If the archive inventory is complete and the class you want
is readable, extract just that class. In this example, Java 8 selects the
base entry for `sample/Example`. Run the examples from `/work`. Choose a new
output directory with an existing parent outside the source directory.

```sh
rea extract-artifact /work/archives/classes.jar \
  --jar-class '{"internal_name":"sample/Example","java_release":8}' \
  --output-root /work/input --json
```

If the CLI returns `VALIDATION_ERROR`, check `fieldErrors` before
looking for a damaged archive. Each `path` identifies what to correct
in the `--jar-class` argument.

- `jarClass` can indicate malformed JSON, such as a missing closing brace.
- `jarClass.internal_name` with `missing: false` means the name was
  supplied. For example, replace `sample.Example` with `sample/Example`.
- `jarClass.java_release` with `missing: true` means the key was omitted.
  Explicit `null` gives the same `invalid_type` code with `missing: false`.
  Supply the intended release as a number, such as `8`.

With MCP, call `open_binary` with the archive path. Then call
`extract_artifact` with the same selector as `jar_class` and a new
`output_root`. For a JAR inside a WAR or EAR, extract that JAR by occurrence
first and open it separately.

Use `normalized_result.artifacts[0].relative_path` under the output root.
In this example the path is `/work/input/sample/Example.class`. Record its
`sha256` and the selected occurrence ID. Check the internal name when
inspecting the class. A readable archive path alone cannot establish which
class the bytes declare. Report the damaged entry separately.

Before exporting, run `rea inspect-artifact ./input/sample/Example.class --json`
or use `inspect_artifact` on the opened class in MCP. Find the root occurrence
in the `inventory_artifact` substep and check its `format_metadata`. For a
class compiled with `javac --release 8`, expect `major_version` 52 and
`minor_version` 0. These fields describe the class file. They cannot tell
you which JDK ran the decompiler or why a method is missing. If inspection
also fails, keep the diagnostic and the original digest. A short name or
a failed export alone does not establish that the input is protected.

### Check which release supplied the class

Suppose a JAR contains `Hello.class` and
`META-INF/versions/11/Hello.class`. Request the class by its internal
name and check `normalized_result.artifacts[0].relative_path`.

```sh
rea extract-artifact demo.jar --jar-class '{"internal_name":"Hello","java_release":17}' \
  --output-root /work/selected --json
```

| Main manifest setting  | `java_release` | Extracted relative path            |
| ---------------------- | -------------- | ---------------------------------- |
| `Multi-Release: true`  | 8              | `Hello.class`                      |
| `Multi-Release: true`  | 17             | `META-INF/versions/11/Hello.class` |
| `Multi-Release: false` | 17             | `Hello.class`                      |

For the second row, inspect `/work/selected/META-INF/versions/11/Hello.class`.
The output keeps the stored path even though the selector names release 17. Use a fresh output root for each comparison.

### Check a damaged versioned entry after extraction

A successful `--jar-class` extraction can still produce an unreadable
class. For example, take a multi-release JAR with an intact Java 8
`Demo.class` at the root and only the first 21 bytes of a Java 17 build
at `META-INF/versions/17/Demo.class`. Both entries can have
`hash_status: "verified"` in the archive inventory. Check their
`artifact_format` values too. Here the base entry is `jvm-class` and the
short entry is `file`.

Selecting Java 17 writes the 21-byte entry without falling back to the
base class. In this example, `inspect-jvm-members` on the extracted file
returns `target_unavailable` with `details.constraint: "file_format_rejected"`.
To examine the earlier implementation separately, select Java 8 in a
fresh directory.

```sh
rea extract-artifact demo.jar --jar-class '{"internal_name":"Demo","java_release":8}' \
  --output-root "$PWD/selected8" --json
rea inspect-jvm-members ./selected8/Demo.class --table methods --name count --json
```

A recovered `count()I` declaration describes only the base class. Keep the
Java 17 diagnostic with the archive evidence.

## Find the method

For example, `sample/Example` has two methods called `read`. Select the
one that takes an `int` and returns an `int` by its descriptor, `(I)I`.

```sh
rea inspect-jvm-members ./input/sample/Example.class --table methods --name read --json
rea inspect-jvm-members ./input/sample/Example.class --table methods --name read --descriptor '(I)I' --include-bytecode --json
```

With MCP, open that same file with `open_binary`, then call
[`inspect_jvm_members`](../../reference/mcp-contracts.md#offline-jvm-field-and-method-declarations)
with these arguments.

```json
{
  "table": "methods",
  "name": "read",
  "descriptor": "(I)I",
  "include_bytecode": true
}
```

Check `subject.identity.sha256` and `normalized_result.internal_name`.
Keep the declaration index and descriptor with the result. Follow
`coverage.next_offset` for additional matches. When `filter_coverage.unresolved`
is nonzero, inspect the unfiltered rows before concluding that a method is
missing.

| What REA reports               | What to keep                                                                                                                                 |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `bytecode.status` is `present` | The class-file offset, length, hex and SHA-256 of the original code array. The code digest excludes exception handlers and other attributes. |
| `absent`                       | The declaration and flags. An abstract or native method can legitimately lack a `Code` attribute.                                            |
| `unavailable`                  | The declaration, reported reason and any other readable rows.                                                                                |

An invalid `Code` exception table yields `bytecode.status: "unavailable"`
with `reason: "malformed-code"`, even when the code array itself is readable.
The method declaration remains available. The
[MCP reference](../../reference/mcp-contracts.md#offline-jvm-field-and-method-declarations)
spells out the exception-table bounds.

For example, in a Java 8 build of `sample/Example`, the instance method
`public int read(int arg) { return arg + 3; }` produced `1b0660ac`. For a
`present` result, read `bytecode.byte_length` bytes from the extracted
class at `bytecode.byte_offset`. Compare those bytes with `bytecode.bytes_hex`
and their digest with `bytecode.sha256`. The original parameter name may
be missing even when the bytes match.

## Keep MCP discovery small

If your client uses [hot/cold discovery](../../reference/mcp-contracts.md#hotcold-catalog-discovery)
and refreshes its tool list, load the tools for the next step together.
When you already know the archive entry's occurrence ID, send this request
to `discover_tools`.

```json
{ "names": ["extract_artifact", "inspect_jvm_members"] }
```

Refresh the list. Open the archive with `open_binary`, pass just that ID in
`occurrence_ids` to `extract_artifact`, then open the returned class file.
For a standalone class, load only `inspect_jvm_members`. If you need to find
the entry first, add `inspect_artifact` and, for a retained inventory,
`inspect_analysis_view` to the same request.

Clients with a fixed tool list can use the [`session,artifact` families](../../reference/mcp-contracts.md#tool-family-advertising-scope)
for extraction and method inspection. Include `application` for
`inspect_analysis_view`. A narrower scope hides other tools on that connection.

## Export an inferred Java view

[Configure a local Vineflower launcher](jvm-analysis.md#configure-the-launcher)
before exporting. Ask before choosing tools or dependencies for someone else.
Keep the input class and the target archive unexecuted.

For an exact selection, give REA the extracted class. An archive prefix such
as `sample/Example` can also select `sample/ExampleHelper`. Use absolute paths,
an existing parent directory and a new destination for each attempt.

```sh
rea inspect-jvm-decompiler --json
rea decompile-jvm-artifact /work/input/sample/Example.class /work/inferred --json
```

Include the `jvm` family if your MCP client limits which tools are available.
With hot/cold discovery, add `inspect_jvm_decompiler` and
`decompile_jvm_artifact` to the tools above. Pass the selected file and
a fresh destination directly to `decompile_jvm_artifact`.

```json
{
  "path": "/work/input/sample/Example.class",
  "output_directory": "/work/inferred"
}
```

Compare the report's target SHA-256 with the class digest from member
inspection. Keep the manifest, emitted source hashes and diagnostics with
the original Evidence. Record the local JDK version alongside the launcher
version. A complete inventory covers the emitted files. It cannot establish
that every input method was reconstructed.

### Read the full Evidence from a summary

For a short CLI result, add `--detail summary` and
`--evidence_output /work/export-evidence.json` to the export command.
Keep the bundle outside the destination. In the CLI response, find
`summary.normalized_result.parent_evidence_id`. Read the entry with that
`evidence_id` in the bundle's `records`.

With MCP, request `"detail": "summary"` in a session that retains Evidence.
Use `normalized_result.parent_evidence_id` from the response in this
`inspect_analysis_view` request while the session is open.

```json
{
  "source": { "kind": "retained-evidence", "evidence_id": "<parent ID>" },
  "view": { "kind": "evidence-json", "offset": 0 }
}
```

In each page's `normalized_result`, check `coverage.exhausted`. If it is
false, use `coverage.next_offset` for the next page. Join the `text` fields
in order before parsing the JSON. This reads the original export without
running the decompiler again.

### Check a dependency

For a second view with a known dependency, use a different destination.

```sh
rea decompile-jvm-artifact /work/input/sample/Example.class /work/with-library \
  --classpath /work/deps/library.jar --json
```

Repeat `--classpath` for each explicit dependency. In MCP, change
`output_directory` and add `"classpath": ["/work/deps/library.jar"]`.
Check the recorded dependency digests. REA reports a missing file and
stops the export. An unrelated JAR can still give the same output
as an omitted library without a warning.

### Compare a direct Vineflower invocation

The examples below also use an optional comparison with
[Vineflower 1.12.0](https://github.com/Vineflower/vineflower/releases/tag/1.12.0)
on JDK 21 outside REA. This lets you change decompiler options that REA
keeps fixed. Use a trusted tool JAR and an empty output directory. Only the
decompiler belongs after `java -jar`.

```sh
java -Xmx384m -XX:ActiveProcessorCount=2 -jar ./tools/vineflower-1.12.0.jar --folder --include-runtime=current --include-classpath=0 --decompile-inner=0 --remove-synthetic=0 --skip-extra-files=1 ./input/sample/Example.class ./direct
```

For this direct invocation, add `--add-external=./deps/library.jar` before
the input to supply the library. Record all options and read the diagnostics.
Vineflower 1.12.0 can skip a missing library with a warning and still exit
successfully. Keep this output separate from the REA export.

## Check what was recovered

Treat generated source as an inference. Check the files the tool actually
wrote, including their extensions. Read diagnostics and comments even when
the command succeeds. Match each requested overload to the original class
and descriptor. A source line or reconstructed name alone cannot establish
a bytecode location.

If the decompiler fails or omits a method, keep the original Evidence and
report exactly which output is missing. Leave the cause unknown unless the
diagnostics or the class establish it. A Java 8 class version alone does
not explain an incomplete decompilation.

### An inferred override

In a Java 8 example, `sample/Document` declares `read(String)` and `read(int)`.
Only the first method implements a declaration from `sample/Library`. Supplying
the interface JAR adds `@Override` to that method in the reconstructed view.
The original source had no such annotation. The two descriptors and code
arrays in `Document.class` stay the same across both views.

### A Java 8 bridge method

For a class `sample/Word` that implements `Comparable<Word>`, check
both forms of `compareTo` before reporting that one is missing. From
the repository root, compile the fixture into a fresh directory. The
`sample` package adds a directory under the `-d` output root.

```sh
javac --release 8 -g:none -d ./input tests/fixtures/jvm/Word.java
rea inspect-jvm-members ./input/sample/Word.class --table methods --name compareTo --include-bytecode --json
```

In `normalized_result.items`, compare `descriptor`, `access_flag_names`
and `bytecode.byte_length` for the two rows. The typed method has
descriptor `(Lsample/Word;)I`. The compiler also emitted a method with
descriptor `(Ljava/lang/Object;)I` and flags `bridge` and `synthetic`.
Its bytecode casts the argument to `Word` and calls the typed method.

In the direct comparison, Vineflower 1.12.0 showed only the typed method.
To inspect the bridge outside REA, keep `--remove-synthetic=0` and add
`--remove-bridge=0` before the input path. Use a fresh output directory.
In this example, the reconstructed bridge declared a parameter named
`param1` but used `var1` in its body. Keep the original bytes and record
the mismatch even if the decompiler reports success.

### A Kotlin property

`kotlin/Pair` declares `getFirst()Ljava/lang/Object;`.
Vineflower 1.12.0 can represent that getter as a `first` property in
`Pair.kt` in the direct comparison. REA requests Java with `--kt-enable=0`.
To reproduce that choice outside REA, add the same option before the input
and choose another empty output directory. Keep both views
and check the getter's original bytes before reporting a missing method.
