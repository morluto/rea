# MFC classes

`inspect_mfc_classes` lists the runtime classes of a Windows program built with
Microsoft Foundation Classes (MFC), and the function that saves and loads each
one. MFC programs carry this table even when they are built without RTTI. Use it
to find the code that defines a program's document file format. The program is not
run, and no Windows computer or disassembler is needed.

```sh
rea inspect-mfc-classes ./app.exe --kind serializable
rea inspect-mfc-classes ./app.exe --limit 0 --json
```

MCP accepts `{ "path": "/absolute/path/to/app.exe" }`. x86, x64 and ARM64 images
are read, with MFC linked statically or from its DLL.

## What it reports

Addresses are RVAs. Add `image_base` to compare them with the addresses in a
disassembler. Each class has:

- `name`, `object_size` and `record_rva` from its `CRuntimeClass` record.
- `schema`: the schema number of a class declared with `DECLARE_SERIAL`, and
  whether it uses `VERSIONABLE_SCHEMA`. It is `null` for other classes.
- `create_object_rva`: the function that creates an object, or `null` when the
  class cannot be created by name.
- `base`:
  - `record`: another class in this image.
  - `import`: a class in the MFC DLL. MFC exports these by ordinal only, so
    `ordinal` is set and `name` is `null`.
  - `root`: `CObject` itself.
  - `unknown`: the base could not be resolved.
- `vftables`: every virtual function table whose `GetRuntimeClass` returns this
  record, with its RTTI type name if there is one, and its `serialize` function.
  Jump thunks are followed to the function body.
- `vftable_link`: how the class relates to those tables.
  - `exact`: RTTI names exactly one of them as this class.
  - `single`: there is only one, and it has no RTTI name. It can belong to a
    derived class that has no record of its own.
  - `ambiguous`: there are several and nothing says which one is the class's own.
  - `other-types`: RTTI names only other classes, which have no record of their
    own.
  - `none`: no table returns this record, which is usual for abstract classes.
- `serialize_shared_by`: how many other classes use the same `Serialize`
  function. `0` means that the function is used by this class only. A high number
  usually means the empty function inherited from `CObject`. The linker can also
  merge identical functions.

`coverage` counts every class whatever page you select.

## Find the file format of a program

1. Run `inspect-mfc-classes` with `--kind serializable`. These are the classes
   that MFC writes with their name and schema number.
2. A document class often has no schema number. Also look for classes with
   `serialize_shared_by: 0`.
3. Decompile each `serialize` address with Ghidra, Hopper, IDA or Kuna to see the
   fields in the order they are written.

## What is not read

- Saved MFC document files
- Classes that only the MFC DLL defines, when the DLL is a separate file. Inspect
  the DLL itself to list them
- Classes written in C++/CLI, and packed programs

Records are recognized by their layout. A class is listed when its base classes
lead to `CObject` or to an imported base, or when a vftable returns its record.
Programs built without optimization, or with a stack frame in every function, use
longer functions that are not decoded, so their classes, vftables and imported
bases can be missing. The 32-bit `certmgr.dll` in Windows 11 is one example.

If two sections of the image overlap, the shared addresses are not read and
`coverage.status` is `partial`.

## Limits

- `max_file_bytes` (default 64 MiB, at most 512 MiB) bounds the bytes read from
  headers, code, data and the import table.
- `max_records` (default 262,144) bounds the possible records and vftables. A
  larger number fails without a partial result.
- `limit` (default 32, at most 1,024) and `offset` page the selected classes.

## Verification

WinMerge 2.16.60.2 for x86, x64 and ARM64, which links MFC statically, was
compared with its published PDB files: every class, vftable, `CreateObject` and
`Serialize` address matches, and so do the object sizes of the x64 build.
TortoiseSVN 1.14 for x86 and x64 and the MFC 14 DLLs cover DLL-linked programs;
each imported base ordinal leads to the expected class in the DLL. The same holds
for the Windows 11 programs that use the MFC 4.2 DLL, such as `mmc.exe` and
`eudcedit.exe`. 305 other programs and libraries returned no classes. Programs
built without RTTI, or without optimization, were not available as real samples.
