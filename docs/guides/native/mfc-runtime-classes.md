# MFC runtime classes

Use `inspect_mfc_runtime_classes` to list the MFC classes that an explicit local
x86 or x64 PE image declares. MFC writes one static `CRuntimeClass` record for
each class that uses `DECLARE_DYNAMIC`, `DECLARE_DYNCREATE` or `DECLARE_SERIAL`.
No symbols, disassembler, Windows host, or target execution is required.

```sh
rea inspect-mfc-runtime-classes /absolute/path/to/application.exe --json
rea inspect-mfc-runtime-classes /absolute/path/to/application.exe --kind serializable --json
```

MCP accepts `{ "path": "/absolute/path/to/application.exe" }`. Page the classes with
`offset` and `limit`; `limit: 0` returns counts only. `coverage` counts every class
whatever page or `kind` you select.

## What it reports

- Addresses are virtual addresses at the preferred `image_base`. `file_offset`
  locates the record in the file.
- `object_size` is `m_nObjectSize` in bytes.
- `schema` is `null` when `m_wSchema` is `0xffff`: the class does not use
  `DECLARE_SERIAL`. Otherwise `number` is its low 16 bits and `versionable` is the
  `VERSIONABLE_SCHEMA` flag (`0x80000000`). `CArchive` writes the class name and this
  number when a program stores an object of the class. A class without a number can
  still write file data: the framework calls `Serialize` of a document directly.
- `create_object` is the address of `CreateObject`, or `null` when MFC cannot
  create the class by name.
- `base` is `null` only for `CObject`. `base.link` says how the file names the base:

| `link`   | Meaning                                                                        |
| -------- | ------------------------------------------------------------------------------ |
| `direct` | The record points to the base record, as in programs that link MFC statically. |
| `getter` | The record points to a function that returns a base record in this image.      |
| `import` | The record points to a function that leads to a class in another image.        |

The base is the one that the record names, which is what `IsKindOf` follows. It can
differ from the C++ base class: in the MFC 14 DLL, `CPropertyPage` derives from
`CDialog`, but its record names `CCommonDialog`.

A base imported by name takes `name` from its symbol. The MFC DLLs export by
ordinal, so those bases keep `dll` and `ordinal` and have a `null` name. This command
does not open that DLL: it cannot give the name, or check that the ordinal belongs to
a class.

## How a record is accepted

Every section is searched, because an image can keep read-only data next to its code:
most records of the x86 MFC 14 DLL are in `.text`.

Other tables can look like a class record, for example a row with a name, a small
number and function pointers. A record must hold an ASCII identifier as its name, a
size of at least one pointer, a schema without undefined bits, a create function in
executable code (or none, when there is no schema number) and a null next-class link.
It is listed only when its base links also lead, record by record, to `CObject` or to
an imported class, no base is larger than its derived class, and its size is not an
address in the image.

`coverage.unresolved_records` counts the records that fail this last step, and any
such record makes `coverage.status` `partial`. They can be other data. They can also
be real classes, for example in an unoptimized build, whose base functions have a
longer form that is not decoded. When no class is listed, unresolved records do not
show that the image uses MFC. A row with an address as its size and no decoded base
link is taken as another kind of table and is not counted.

## What stays unknown

The report does not link a class to its vftable or to `Serialize`, and it does not
decode field layouts or saved archives. A class without one of the three macros has
no record, and a packed image can hide its records. A row in the program's own data
that has the same layout and points to a real class record is listed as a class.

## Failures

Images for other machines, such as ARM64, are refused as `unsupported`.
`max_file_bytes` (default 64 MiB, ceiling 512 MiB) bounds both the file size and the
section bytes scanned. `max_records` (default 65,536, at most 1,048,576) bounds the
records that look like a class. Neither refusal returns partial results.
