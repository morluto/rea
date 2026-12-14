# Android application artifacts

Use the connected server's advertised Android tools. Repository main and npm
4.1.0 include this family. A skill installation alone cannot add it to an
older server.

Start with `inspect_android_package` on the caller's APK path for package
identity, manifest declarations, coverage, and inline Evidence. Use
`search_android_classes` (`limit` defaults to 256; follow a non-null `next_offset`
with the same query and stop when it is `null`) to find candidates, `inspect_android_class`
for one class's members, `inspect_android_method` for decompilation, and
`trace_android_references` for incoming static references. Each call takes its
own APK path and explicit selectors; do not open a native session first.
Choose an `overload_index` from the class inventory when methods are ambiguous
instead of guessing.

For package, class, method and reference inspection, omitted `detail` can
return a summary when the complete result exceeds the agent result budget.
Request `detail: "complete"` for a full inline result. Over MCP, request
`detail: "summary"` to retain the complete Evidence and use
`normalized_result.parent_evidence_id` with `inspect_analysis_view` for
later pages. On the CLI, an explicit summary requires `--evidence_output`.
This command writes a bundle and selects its component page.

```sh
rea inspect-android-package APK --detail summary --evidence_output PATH --view '{"kind":"android","facet":"components"}'
```

For a package summary, the `components` facet pages the component rows omitted
from the counts. The `manifest` facet pages the manifest text. For class members,
use `{"kind":"android-class","facet":"methods"}` or select `fields`,
`inner-classes`, or `mapping-symbols` when a mapping was supplied. For individual
static references, use `{"kind":"android-references","facet":"references"}`.

For JNI implementations, discover `inspect_android_jni_bindings`. Select raw
DEX class/method identities and optional descriptors, ABI or logical library
paths. Prefer `detail: "summary"`; complete Evidence remains retained and
`android-jni` views page declarations, libraries, candidates or binding rows
with exact fields. Global native-pair ambiguity survives class selection.
Preserve slot/relocation provenance and source coverage: matched means observed
candidate presence; partial scans do not establish uniqueness or absence.
This reads DEX/ELF bytes without loading the APK into the decompiler or executing
target code. Runtime registration and loading remain unknown. See the
[JNI guide](https://github.com/morluto/rea/blob/main/docs/guides/android/android-analysis.md#link-native-declarations-to-jni-candidates).

For an R8/ProGuard release build with its `mapping.txt`, pass the absolute
`mapping_path` to `inspect_android_class` or `inspect_android_method`. Prefer
`detail: "summary"` to receive normalized symbols or the selected body without
duplicate raw class metadata. Complete Evidence stays retained under the linked
parent ID and can be exported; CLI summary delivery requires `--evidence_output`.
Request complete detail when you need the full inline response. Keep
selecting by observed names; the separate `mapping` block reports each symbol
as `mapped`, `ambiguous` or `unmapped` after checking DEX types and prototypes.
REA does not verify that the mapping belongs to the APK build.

The provider requires a separately supplied headless JADX MCP JAR 0.8.0 and
Java 17 or newer. `REA_JADX_MCP_JAR` selects the absolute JAR path; `JAVA_HOME`
can select Java. Use `rea doctor --provider jadx --json` to check the JADX
configuration and obtain remediation for missing prerequisites. Java and the
headless JADX MCP JAR remain caller-supplied; REA setup does not install or
configure them. Configuration readiness does not establish successful analysis
of a particular APK.

Linux and macOS use the POSIX owned-process boundary. Windows x64 requires the
matching bundled native controls and uses an owned Job Object with bidirectional
stdio. A full JDK, including `jdk.compiler`, is required on every host; Windows
`JAVA_HOME` selects `bin\java.exe`. Consult the Android guide for actual host
verification coverage. Calls use one worker and provider deadlines; optional
`REA_JADX_HEAP_MIB` selects the JVM heap and `REA_JADX_OPERATION_TIMEOUT_MS`
the per-operation deadline (integer milliseconds from 1 to 2147483647, default
120000). To change that deadline on a running MCP server, set
`jadx.operation_timeout_ms` through `update_analysis_settings`, then retry after
work and cleanup settle. Newly accepted operations use the override; accepted
work keeps its budget. Changing the launch environment requires a new process.
The MCP client's tool timeout must also allow the selected deadline. The APK is never launched,
and no emulator is required.

Manifest entries and decompiled text are static observations, not execution or
policy enforcement. Incoming references are recovered static relationships;
reflection, dynamic loading, and unresolved calls remain unknown. Preserve
artifact digests, locations, diagnostics, and incomplete coverage. For archive
members rather than code analysis, use `open_binary` and `inspect_artifact`.

## Android bugreports

Use `inspect_android_bugreport` for an explicit local bugreport ZIP when the
question concerns which device and build produced it, what the report contains,
or where a section or service dump is. No device, ADB, `open_binary`, or target
execution is required. The CLI equivalent is `inspect-android-bugreport PATH`.
The result is an index, not the text: each section and `DUMP OF SERVICE` has a
`line`, `byte_offset`, `line_count` and `byte_length` in the main report. Read
the text by extracting that member and reading the range: `open_binary` the
ZIP, `inspect_artifact` to find the entry whose `logical_path` equals
`main_report.path`, then `extract_artifact` with that entry's `occurrence_id`.
This tool does not make the ZIP the active target. Do not load the whole
report, which is often tens of megabytes.
`duration_seconds` is what dumpstate or dumpsys printed. Members under
`FS/data/tombstones/` and `FS/data/anr/` are listed by role and not parsed.
Preserve the artifact SHA-256 and report `partial` coverage: it means no main
report was selected, or a marker or header line exceeded `max_line_bytes`. A bugreport is
the device's own snapshot at collection time, not its current or complete
state. See
[Android bugreport inspection](https://github.com/morluto/rea/blob/main/docs/guides/android/android-bugreport.md).
