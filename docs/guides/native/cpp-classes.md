# C++ classes in programs and libraries

`inspect_cpp_classes` lists the C++ classes of a Windows, Linux or Android program
or library: their names, their base classes, and the addresses of their virtual
functions. It reads the type information (RTTI) that the compiler stores in the
file. For a Windows program built with Microsoft Foundation Classes (MFC), it can
also list the MFC class records and the function that saves and loads each class.
The program is not run, and no disassembler is needed.

```sh
rea inspect-cpp-classes ./app.exe
rea inspect-cpp-classes ./libgame.so --name Player --slots
rea inspect-cpp-classes ./app.exe --function-address 0x1c5a0
rea inspect-cpp-classes ./app.exe --kind mfc-serializable
```

MCP accepts `{ "path": "/absolute/path/to/app.exe" }`. Two kinds of files are read:

- Windows PE files for x86, x64 and ARM64. `source` is `msvc-rtti`, or `mfc` for
  the MFC kinds. All addresses are RVAs: add `image_base` to compare them with the
  addresses in a disassembler.
- ELF programs and libraries for x86, x86-64, ARM, AArch64 and RISC-V, such as
  Linux programs and the `.so` files in an Android app. `source` is `itanium-rtti`.
  All addresses are the virtual addresses in the file: add the base address that
  your disassembler uses for a library.

## Choose what to list

- `kind`:
  - `rtti` (default): every class with RTTI.
  - `mfc` (PE only): the runtime class records of an MFC program. They exist even when the
    program was built without RTTI.
  - `mfc-serializable` (PE only): only the MFC classes with a schema number.
- `name`: only classes whose name contains this text. Upper and lower case are
  different.
- `function_address`: only classes with the function at this address in a vftable. Use it when a
  decompiler shows an unnamed function and you want to know its class. A function
  that a class inherits is in the vftable of that class too.
- `slots`: list the address of every virtual function. Without it, each vftable
  has only its `slot_count`.
- `limit` (default 32, at most 1,024) and `offset` page the selected classes.
  `--limit 0` returns only the counts.

`function_address` and `slots` need kind `rtti`.

## RTTI classes in PE files

- `name` is the readable name, such as
  `` `anonymous namespace'::Worker `` or `std::ctype<char>`. `type_name` is the
  encoded name in the program. If a name cannot be decoded, for example for a
  class local to a function, `name` is the encoded name too.
- `hierarchy`:
  - `read`: `bases` is complete.
  - `not-found`: no vftable or derived class leads to the hierarchy record. This
    is usual for types that are only thrown or caught.
  - `unreadable`: the record is damaged, so the bases are unknown.
- `bases` lists direct and indirect base classes in declaration order. A base with
  `depth` 2 belongs to the closest base with `depth` 1 before it.
  - `offset` is the position of the base in the object.
  - `virtual` is set for a virtual base. Its position is not fixed: add the
    `vbtable_offset` entry of the vbtable at `vbtable_pointer_offset` to it.
  - `accessible` is `false` for a base that is private or protected.
- `vftables` has one entry for each table of virtual functions.
  - `object_offset` is the position of its pointer in the object. It is `0` for
    the first table.
  - `slots` are the functions in order. Jump thunks are followed to the function
    body, also when they first adjust the object pointer for a second base class.
    On ARM64, a virtual function that only forwards to another function in this
    way is shown as that function. In programs built with Clang, a slot for a second
    base class can show the small adjusting function itself. `imported_slots` names
    the slots that lead to another DLL.

`coverage` counts every class whatever you select. Names that are not UTF-8 are
shown byte by byte as Latin-1 characters, and `limitations` says so.

## RTTI classes in ELF files

- `name` is the readable name, such as `(anonymous namespace)::Worker` or
  `std::vector<int>`. `type_name` is the encoded name.
  - A class local to a function follows the function: `app::run(int)::Local`.
  - A lambda shows its parameters and its number in the function, such as
    `main::{lambda(int)#1}`. A parameter declared `auto` shows as `auto:1`.
  - A name that contains an expression or the address of a function is not decoded,
    so `name` is encoded too. So is a name longer than 4,096 characters.
- `bases` lists the direct base classes only. Follow `index` to find the bases of a
  base.
  - `index` is `null` for a class from another library, such as
    `std::runtime_error` from the C++ runtime.
  - `offset` is the position of the base in the object.
  - `virtual` is set for a virtual base, and `offset` is `null`. The position is in
    the vftable, `vftable_offset` bytes from its address.
  - `accessible` is `false` for a base that is private or protected.
- `hierarchy` is `unreadable` when a base points at something that is not type
  information.
- `vftables` has one entry for each table of virtual functions.
  - `object_offset` is the position of its pointer in the object.
  - `slots` are the functions in order. A slot for a second base class is often a
    small function that adjusts the object pointer and jumps to the real one. The
    real function is in the first vftable of the class.
  - A slot is `null` when it is empty or when it leads to another library.
    `imported_slots` names the function in the other library. The name
    `__cxa_pure_virtual` means that the class does not implement the function.
  - `possible_slots` lists the next functions after a gap of empty slots, starting
    at slot number `first`. GCC leaves the destructor slots of an abstract class
    empty, and in a program with the C++ runtime linked in, also the slots of
    functions that the class does not implement. So the functions often belong to
    this class, but they can also belong to a class compiled without RTTI.
    `function_address` finds them too, and `coverage.status` is `partial`.
  - A class with virtual bases can have more tables that are used only while a
    derived class is constructed. They are listed like the others.

A stripped library still has its type information, so class names are available
even when all function names are gone. A program linked against the C++ runtime
statically also lists the classes of the runtime, such as `std::exception`.

## MFC classes

Each class has:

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

1. Run `inspect-cpp-classes` with `--kind mfc-serializable`. These are the classes
   that MFC writes with their name and schema number.
2. A document class often has no schema number. Also look for classes with
   `serialize_shared_by: 0`.
3. Decompile each `serialize` address with Ghidra, Hopper, IDA or Kuna to see the
   fields in the order they are written.

## What is not read

- macOS and iOS programs, and Windows programs built with GCC or Clang for MinGW
- Classes without virtual functions, and classes of programs built without RTTI.
  For an MFC program, use kind `mfc`
- Packed programs, and classes written in C++/CLI
- Saved MFC document files
- MFC classes that only the MFC DLL defines, when the DLL is a separate file.
  Inspect the DLL itself to list them

A vftable has no stored length. Its slots end at the first value that is not the
address of code. When a function pointer directly follows the table, such as the
start of an MFC message map, it is counted as one more slot. A program without
base relocations has less information to tell addresses from other data, and
`limitations` says so.

MFC records are recognized by their layout and by a class name in ASCII letters. A
class is listed when its base classes lead to `CObject` or to an imported base, or
when a vftable returns its record.
Programs built without optimization, or with a stack frame in every function, use
longer functions that are not decoded, so their classes, vftables and imported
bases can be missing. The 32-bit `certmgr.dll` in Windows 11 is one example.

If two sections of the image overlap, the shared addresses are not read and
`coverage.status` is `partial`.

For ELF files, empty slots at the end of a vftable are not counted, and a vftable
with only empty slots is not listed. If a file uses
relocations that are not decoded, `coverage.status` is `partial`.

## Limits

- `max_file_bytes` (default 64 MiB, at most 512 MiB) bounds the bytes read from
  headers, code, data, base relocations and the import table. For ELF files these
  are the parts that are loaded into memory. Debug information is not read.
- `max_records` (default 262,144) bounds the class, base, vftable and slot records, and
  in ELF files the pointers to other libraries. A larger number fails without a partial result.

## Verification

RTTI classes were compared with the published PDB files of WinMerge 2.16.60.2 for
x86, x64 and ARM64. All public type descriptors and vftables were found, except
the vftable of `_com_error`, which has no RTTI. In the x64 build, the direct bases
and offsets of all 833 comparable classes match. Of 709 comparable vftables, 664
have the exact number of slots and 45 have one more. Names were compared with
`llvm-undname`.

ELF files were compared with their dynamic symbols and relocations. In 25
libraries, among them libstdc++, LLVM, Clang, Qt 5 and ICU for x86-64 and the
Android C++ runtime for four processors, every exported class was found with the
right name and bases. Every exported vftable with type information was found, and
nearly all have the exact number of slots. The others miss empty slots at the end,
or have extra slots from function pointers that follow. Of 67,539 class names in
421 programs and libraries, the 56,587 without lambdas or local classes match
`llvm-cxxfilt`. Of 4,603 other names from Linux libraries, nearly all with
lambdas or local classes, 4,480 are decoded. They match `c++filt`, except for 10
where `c++filt` repeats a type from an earlier function. RISC-V files were not
available as real samples.

For MFC records, WinMerge 2.16.60.2 for x86, x64 and ARM64, which links MFC statically, was
compared with its published PDB files: every class, vftable, `CreateObject` and
`Serialize` address matches, and so do the object sizes of the x64 build.
TortoiseSVN 1.14 for x86 and x64 and the MFC 14 DLLs cover DLL-linked programs;
each imported base ordinal leads to the expected class in the DLL. The same holds
for the Windows 11 programs that use the MFC 4.2 DLL, such as `mmc.exe` and
`eudcedit.exe`. 305 other programs and libraries returned no classes. Programs
built without RTTI, or without optimization, were not available as real samples.
