# Java runtime images (jimage)

A JDK, and an app shipped with its own Java runtime, keep their classes in one
file named `lib/modules`. `jlink` and `jpackage` write it. The app's own code
can be in there too, so check it when a bundled Java app has no JAR.

```sh
rea inspect-artifact MyApp/runtime/lib/modules --json
rea extract-artifact MyApp/runtime/lib/modules --output-root /absolute/output --json
```

MCP uses `inspect_artifact` and `extract_artifact`. REA reads the file itself,
so no JDK is needed and no class from the image is loaded or run.

## What the inventory reports

Each module resource is one entry. Its path starts with the module name, such as
`java.base/java/lang/String.class`. The entry has the resource size, the stored
size when it is compressed, the position in the file and the SHA-256 of the
decompressed bytes.

`format_metadata` on the file itself holds:

| Field                            | Meaning                                                           |
| -------------------------------- | ----------------------------------------------------------------- |
| `modules`                        | Names of the modules that have resources in the image             |
| `major_version`, `minor_version` | Image format version, not the Java version                        |
| `byte_order`                     | Byte order of the platform the image was made for                 |
| `payload_entry_count`            | Module resources, each listed as an entry                         |
| `tree_record_count`              | `/modules` and `/packages` lookup records, counted but not listed |
| `declared_resource_count`        | Number of resources in the header, which covers both kinds        |

The lookup records are the directory listings the Java runtime uses to find
packages. They hold no application bytes.

To find the app's own code, look for modules in `modules` whose names do not
start with `java.` or `jdk.`.

## Versions and compression

REA reads major version 1. JDK 17 and JDK 25 write version 1.0, and JDK 27 writes
version 1.1. The JDK's own `jimage` tool opens only the version of its release;
REA opens both. Another major version is refused as `unsupported`. If a newer
minor version adds location attributes that REA does not know, the resources are
still listed, coverage is `unknown` and a limitation gives the count.

REA reads uncompressed resources and single-stage `zip` resources
(`jlink --compress=2` or `--compress=zip-6`). The compressed header must mark
the stage as final and declare an output size that matches the resource size.
An intermediate result can be the same size as the final resource.

Entries that need another stage or use constant pool sharing
(`jlink --compress=1`, named `compact-cp` in the image) stay listed with
`hash_status: "unavailable"`. Coverage is `unknown`. You can still extract
other entries individually. To get the unavailable bytes, use `jimage extract`
from the JDK that made the image.

## Coverage

Coverage is `complete` when the index, the entries and the lookup records account
for every byte. `jlink` ends the file with an eight-byte record that has no entry
of its own. It holds the positions of the `/modules` and `/packages` records, and
REA accepts it only when both values match. Any other uncovered byte range is
reported with its size and first offset.

## Limits

`artifact_limits.jimage.index_bytes` (default 64 MiB) bounds the header and tables.
`artifact_limits.jimage.directory_bytes` (default 256 MiB) bounds what REA keeps of
them in memory. A full JDK has an index of about 1.5 MB. Decompressed bytes count
toward `artifact_limits.expanded_bytes`. See
[artifact reader admission](../../reference/limits-and-recovery.md#artifact-reader-admission).

## Verification

Every entry was compared with an independent parser on the images of JDK 17, 25
and 27, and on `java.base` images made with JDK 25 without compression and with
`zip-6`: paths, positions, sizes and SHA-256 all matched. The `zip-6` image also
matched the files written by `jimage extract`. Big-endian images are covered by
generated fixtures only.
