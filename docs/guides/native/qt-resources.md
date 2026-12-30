# Qt resources

Qt applications and libraries often carry their QML files, `qmldir` files,
images, translations and shaders inside the program. `inspect-artifact` and
`extract-artifact` list and extract them on macOS, Linux and Windows. REA does
not run the program and does not need Qt.

```sh
rea inspect-artifact ./app.exe
rea extract-artifact ./app.exe --output-root "$PWD/app-resources"
```

Two kinds of input are read:

- `.rcc` resource files, format versions 1 to 3. They are recognized by their
  `qres` header, not by the file name.
- Resources compiled into ELF, PE and single-architecture Mach-O programs and
  libraries. No symbols or debug information are needed.

A universal Mach-O file still lists its architecture slices. Extract one slice,
then inspect the extracted file.

## What the inventory lists

For a program, the root's content format stays native, for example `pe`, and
`manifest.root_format` is `qt-rcc`. The root occurrence's `format_metadata`
(`kind: "qt-rcc"`) has one row in `collections` for each resource tree, with the
file offsets of its directory, name and data tables. A program usually has one
tree for each `.qrc` file it was built from. `format_version` and `flags` are
`null` for a program, because only an `.rcc` file has a header.

Each file is an occurrence:

- `source_path` is the path that Qt code uses, for example `:/app/Main.qml`.
- `logical_path` is the path used for lookup and extraction: `app/Main.qml`.
- `format_metadata` (`kind: "qt-rcc-entry"`) has the collection index, the
  compression, Qt's language and territory numbers, and `modified_ms`, the signed
  number of milliseconds since the Unix epoch. Version 1 has no timestamp and
  reports `null`, as do values outside the safe integer range. REA preserves an
  encoded `0`, which Qt also uses when the time is unavailable.

A file stored for one language gets a suffix with those numbers, for example
`Main.qml@lang42-territory82`. When several files have the same path, the later
ones end in `@2`, `@3` and so on.

Files compressed with zlib or Zstandard are decompressed when they are hashed or
extracted. If one of them is damaged, that file is reported as unreadable.

## How resources in a program are found

REA searches the whole program for resource trees. It accepts a tree only when
its nodes are consistent and the names next to it match the hashes that Qt
stores with them. It then looks for the data table beside the names.

Resources can be missing from the list when the program is packed or encrypted,
when it builds or downloads them at run time, or when its tables are not next to
each other. An empty list is not proof that a program has no Qt resources.

Files are listed without content, and coverage is `unknown`, when the start of
the data table could not be established. This happens when the program creates
the data at run time, or when the entries fit more than one position and the
layout of the other tables does not settle it. The latter mostly affects trees
with a single uncompressed file.

## Limits

Set these per call with `artifact_limits.qt_rcc`.

| Field             | Default | What it bounds                               |
| ----------------- | ------- | -------------------------------------------- |
| `entry_count`     | 262144  | Files and directories in all resource trees  |
| `directory_bytes` | 64 MiB  | Bytes of directory and name tables           |
| `path_bytes`      | 64 MiB  | Bytes of the paths built from the name table |

When a program reaches one of the first two limits, it is inspected as a normal
program and a limitation names the field to raise. `extract-artifact` stops with
the same information.

The decompressed size of each file counts toward
`artifact_limits.expanded_bytes`. See
[limits and recovery](../../reference/limits-and-recovery.md).

## What is not read

REA does not decode QML bytecode (`.qmlc`) or compiled shaders (`.qsb`). It
extracts them as files. It does not read Qt's class metadata, signals or slots.

## Verification

Seven `.rcc` files made with Qt 6.12.1's `rcc` covered the three format versions
and each compression. All extracted files were identical to their sources.

The Qt 6.12.1 libraries for Linux x64, Windows x64 and macOS (both architectures), and the Qt 5.15.2
libraries for Linux x64 and 32-bit Windows, gave 797 resource trees with 19,177
files. Every PNG was complete, and files that the platforms share matched apart
from line endings and platform-specific files. The content of three files was
reported as unknown. Programs built with Qt 4 were not tested.
