# Reconstruct source for one JVM class

Start with the exact `.class` file you want to understand. REA can show
what the compiler stored, including a method's original bytes. A separate
decompiler can suggest source code. Keep both results so you can check
a missing or surprising method against the class.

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

## Find the method

For example, `sample/Example` has two methods called `read`. Select the
one that takes an `int` and returns an `int` by its descriptor, `(I)I`.

```sh
rea inspect-jvm-members ./input/Example.class --table methods --name read --json
rea inspect-jvm-members ./input/Example.class --table methods --name read --descriptor '(I)I' --include-bytecode --json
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

## Generate a separate source view

This optional example uses a local JDK 21 and
[Vineflower 1.12.0](https://github.com/Vineflower/vineflower/releases/tag/1.12.0)
outside REA. Ask before choosing tools or dependency files for someone else.
REA does not install, launch or supervise this decompiler.

Use a trusted copy of the tool, an empty output directory and one selected
class file. Only the decompiler belongs after `java -jar`. Never launch the
target archive or load its classes. Vineflower's [`--only` option](https://vineflower.org/usage/)
matches a prefix, so selecting `sample/Example` in an archive can also emit
`sample/ExampleHelper`.

```sh
java -Xmx384m -XX:ActiveProcessorCount=2 -jar ./tools/vineflower-1.12.0.jar --folder --include-runtime=current --include-classpath=0 --decompile-inner=0 --remove-synthetic=0 --skip-extra-files=1 ./input/Example.class ./inferred
```

This uses the selected JDK's runtime. If you have a required library, add
`--add-external=./deps/library.jar` before `./input/Example.class`. Repeat for each
explicit dependency. Record the tool and JDK versions, options, dependency
digests, diagnostics and output digest alongside the class digest. Keep each
attempt in a separate directory.

Check that each requested JAR exists and matches the intended library.
Vineflower 1.12.0 can warn about a missing JAR, ignore it and still exit
successfully. Report the missing dependency with the partial result. Confirm
the intended file before retrying. An unrelated JAR can give the same output
without a warning.

## Check what was recovered

Treat generated source as an inference. Check the files the tool actually
wrote, including their extensions. Read diagnostics and comments even when
the command succeeds. Match each requested overload to the original class
and descriptor. A source line or reconstructed name alone cannot establish
a bytecode location.

### An inferred override

In a Java 8 example, `sample/Document` declares `read(String)` and `read(int)`.
Only the first method implements a declaration from `sample/Library`. Supplying
the interface JAR adds `@Override` to that method in the reconstructed view.
The original source had no such annotation. The two descriptors and code
arrays in `Document.class` stay the same across both views.

### A Java 8 bridge method

For a class `sample/Word` that implements `Comparable<Word>`, check
both forms of `compareTo` before reporting that one is missing.

```sh
rea inspect-jvm-members ./input/Word.class --table methods --name compareTo --include-bytecode --json
```

In a fixture compiled with `javac --release 8 -g:none`, the typed method
had descriptor `(Lsample/Word;)I`. The compiler also emitted a method with
descriptor `(Ljava/lang/Object;)I` and flags `bridge` and `synthetic`.
Its bytecode casts the argument to `Word` and calls the typed method.

Vineflower 1.12.0 showed only the typed method with the options above.
To inspect the bridge, keep `--remove-synthetic=0` and add
`--remove-bridge=0` before the input path. Use a fresh output directory.
In this example, the reconstructed bridge declared a parameter named
`param1` but used `var1` in its body. Keep the original bytes and record
the mismatch even if the decompiler reports success.

### A Kotlin property

`kotlin/Pair` declares `getFirst()Ljava/lang/Object;`.
Vineflower 1.12.0 can represent that getter as a `first` property in
`Pair.kt`. To compare a Java view, add `--kt-enable=0` before the
input path and choose another empty output directory. Keep both views
and check the getter's original bytes before reporting a missing method.

| What REA reports               | What to keep                                                                                                                                 |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `bytecode.status` is `present` | The class-file offset, length, hex and SHA-256 of the original code array. The code digest excludes exception handlers and other attributes. |
| `absent`                       | The declaration and flags. An abstract or native method can legitimately lack a `Code` attribute.                                            |
| `unavailable`                  | The declaration, reported reason and any other readable rows.                                                                                |

If the decompiler fails or omits a method, keep the original Evidence and
report exactly which output is missing. Leave the cause unknown unless the
diagnostics or the class establish it. A Java 8 class version alone does
not explain an incomplete decompilation.
