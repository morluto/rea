# COFF object files

Use `inspect_coff_object` to read an unlinked Windows object file (`.obj`) as
produced by MSVC, clang-cl or an assembler, without a disassembler or a Windows
host. It lists the sections, symbols and relocations a linker would consume.

```sh
rea inspect-coff-object main.obj --json
rea inspect-coff-object main.obj --view symbols --limit 100 --json
rea inspect-coff-object main.obj --view relocations --json
```

MCP accepts `{ "path": "/absolute/path/to/main.obj" }`. CLI paths may be
relative to the current directory; MCP paths must be absolute. The file is only
read.

## What it reports

- `header` holds the machine, section and symbol counts, timestamp, header
  characteristics and the string-table size. Machines covered are i386, amd64,
  ARM, Thumb, ARMNT, ARM64, ARM64EC and ARM64X.
- `view: "sections"` (the default) lists each section's name, sizes, file
  offsets, characteristics and decoded flags, alignment, and, for a COMDAT
  section, its selection rule, associated section and checksum.
- `view: "symbols"` lists symbols by their ordinal among primary records, with
  the table slot in `index`. Auxiliary records follow their symbol: section
  definitions, function definitions, weak externals and file names are decoded;
  any other record is returned as raw bytes.
- `view: "relocations"` lists the relocations of every section in order, each
  with the machine's relocation name when REA knows it. A section flagged
  `IMAGE_SCN_LNK_NRELOC_OVFL` has its real count read from its first record.

`coverage` counts all three lists whichever page you select. `limit: 0` returns
the counts alone. Long section names (`/N`) and long symbol names are resolved
from the string table within `max_text_bytes`.

Names are returned as stored. A name that is not valid UTF-8 has `text: null`
and its bytes in `bytes_hex`.

## What it refuses

An object that cannot be read consistently fails whole, with no partial result:

- A file shorter than its header, section table, symbol table or string table.
- Section data, relocations, line numbers, the symbol table or the string table
  that overlap each other.
- A symbol naming a section that does not exist, or a relocation naming a symbol
  slot past the symbol table.
- A string-table offset outside the string table.

Big-object files (`/bigobj`), import objects and anonymous objects are
unsupported and say so. A linked PE image is not an object file; use the PE
tools.

## What it does not read

Section contents, line-number tables, CodeView and other debug records and the
text of `.drectve` linker directives are located but not decoded.
`inspect_artifact` does not yet recognize COFF objects, and archive members are
not read through this tool.
