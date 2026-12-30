# ELF and Mach-O initializer functions

`inspect_native_initializers` / `inspect-native-initializers` lists the
functions that one local ELF or Mach-O image declares to run before `main` and
at exit. It reads the file without executing it and does not need a
disassembler provider.

```bash
rea inspect-native-initializers /absolute/path/to/program --json
rea inspect-native-initializers ./Universal.app/Contents/MacOS/App --architecture arm64 --json
```

The CLI resolves relative paths against the caller's working directory; MCP requires an
absolute filesystem path. See the shared [caller-selected paths](../../reference/mcp-contracts.md#caller-selected-paths)
contract for the recorded selection:

```json
{
  "name": "inspect_native_initializers",
  "arguments": { "path": "/artifacts/program", "offset": 0, "limit": 64 }
}
```

A universal Mach-O requires `architecture` (`x86`, `x86_64`, `arm`, `arm64`,
`arm64e` or `arm64e.x1`) to select one slice. A CPU family with one slice is
selected by its family name; `arm64e` and `arm64e.x1` each read only a slice of
that subtype, as `lipo -thin` does. When several slices share the family, such
as the `arm64` and `arm64e` slices of stock macOS tools or the `arm64e` and
`arm64e.x1` slices of `/bin/ls` on macOS 27, the value must name the slice's
subtype: `arm64` reads the `arm64` (or `arm64v8`) slice, `arm64e` the `arm64e`
slice, `arm64e.x1` the `arm64e.x1` slice, and `x86_64` the canonical `x86_64`
slice. REA does not choose a slice by preference. When no slice or several
slices carry the named subtype (capability bits are ignored when comparing), the
request fails on `architecture`. `slice` reports the selected
subtype, and `limitations` lists the same-family slices that were not read and
the value, if any, that selects each. A slice whose Mach-O header does not match
its FAT declaration, such as a different CPU subtype, is listed as unverified,
and no value is offered for it. ELF files and thin Mach-O files do not take
`architecture`.

## Sources

ELF entries are listed in this order:

| Kind            | Source                                                                                |
| --------------- | ------------------------------------------------------------------------------------- |
| `preinit_array` | `DT_PREINIT_ARRAY` / `DT_PREINIT_ARRAYSZ`, else `.preinit_array`                      |
| `init`          | `DT_INIT`                                                                             |
| `init_array`    | `DT_INIT_ARRAY` / `DT_INIT_ARRAYSZ`, else `SHT_INIT_ARRAY` or `.init_array*` sections |
| `ctors`         | legacy `.ctors` and `.ctors.*` sections                                               |
| `fini`          | `DT_FINI`                                                                             |
| `fini_array`    | `DT_FINI_ARRAY` / `DT_FINI_ARRAYSZ`, else `SHT_FINI_ARRAY` or `.fini_array*` sections |
| `dtors`         | legacy `.dtors` and `.dtors.*` sections                                               |

Section fallback applies when the dynamic tag is absent, as in static
executables and relocatable objects. Mach-O entries come from sections typed
`S_MOD_INIT_FUNC_POINTERS` (`mod_init`), `S_INIT_FUNC_OFFSETS`
(`init_offsets`) and `S_MOD_TERM_FUNC_POINTERS` (`mod_term`).

## Entries

Each `entries[]` item reports:

- `slot_va`, `slot_file_offset`, `slot_bytes` and `slot_section`: where the
  pointer or offset is stored. For a universal Mach-O, file offsets are
  relative to the whole file, not the slice. For `init` and `fini` the slot is
  the `DT_INIT` / `DT_FINI` value field in the dynamic section. The virtual
  slot uses the address declared by `PT_DYNAMIC` when the entire field maps to
  those file bytes. Otherwise `slot_va` and `slot_section` are null, a limitation
  explains the missing mapping, and the original file field stays available.
- `value_va`, `value_file_offset` and `section`: the resolved target address,
  its file offset and its containing section. These are null when the value
  was not established. In a linked ELF, file offsets come only from `PT_LOAD`:
  an unmapped or zero-filled target keeps its observed address but has a null
  file offset, even if a section header declares bytes at that address. ET_REL
  targets retain their relocation symbol's section-relative coordinates.
  A file offset is also null when load segments map the
  address ambiguously (overlapping segments with different file offsets, or
  file and zero-fill memory), and the report is then `incomplete`.
- `symbol`: a defined symbol whose value equals the target exactly, or the
  import name of an unresolved symbolic relocation or chained bind.
- `resolution`: how the value was obtained.

| Resolution          | Meaning                                                              |
| ------------------- | -------------------------------------------------------------------- |
| `raw`               | The stored word, used when no relocation or fixup covers it          |
| `relative_addend`   | An `R_*_RELATIVE` relocation addend (RELA, or the REL in-place word) |
| `relr`              | A `DT_RELR` packed relative relocation                               |
| `symbol_addend`     | A section relocation against a defined symbol plus its addend        |
| `chained_fixup`     | A Mach-O chained-fixup rebase target                                 |
| `dyld_info_rebase`  | A Mach-O `LC_DYLD_INFO` rebase opcode target                         |
| `offset_table`      | A 32-bit `__init_offsets` value added to the image base              |
| `unresolved_import` | A relocation or bind against an undefined symbol                     |
| `unresolved`        | A slot whose value this inspection cannot establish                  |

Keep `slot_va` when matching ELF entries to relocations. Two load
segments can map the same file bytes to different virtual addresses.
For example, run `rea inspect-native-initializers program --json` on
an image where both arrays start at file offset 512 and only the first
virtual slot has a relative relocation.

| `kind`          | `slot_file_offset` | `slot_va` | `resolution`      | `value_va` |
| --------------- | ------------------ | --------- | ----------------- | ---------- |
| `preinit_array` | 512                | `0x200`   | `relative_addend` | `0x100`    |
| `init_array`    | 512                | `0x1200`  | `raw`             | `0x0`      |

The relocation applies at `0x200`. The second mapping retains the
stored zero. Grouping rows by file offset alone would lose the distinction
and could assign the first target to both arrays.

A bound import name over the 1024-byte name budget is reported as no name and
makes the report `incomplete` with a counted limitation.

Symbol and section names are untrusted file text and carry
`trust: "observed-untrusted"`.

For PIE executables and shared objects the array slots are usually zero on
disk. A slot is reported `unresolved`, never as its stored zero, when the
dynamic relocation tables use an encoding this inspection does not decode
(for example legacy Android APS1 relocations or an unsupported machine). Relative
relocations are decoded for x86-64, i386, AArch64, 32-bit ARM and RISC-V
(RV32/RV64). RISC-V word-sized absolute relocations also resolve defined
symbols in section tables; imported symbols remain unresolved imports. TLS
and indirect-function resolver results are not treated as function addresses.
MIPS64 section REL/RELA records use an unsupported compound encoding; affected
slots remain unresolved rather than falling back to their stored words.
A slot is also `unresolved` when a dynamic relocation writes only part of it, starts
inside it, or writes it more than once with different values.

Android APS2 packed REL/RELA tables are decoded through the same relocation
rules, including grouped offsets, signed addend deltas and zero-addend groups.
Their relative slots use `relative_addend`; unresolved symbolic or indirect
values remain unresolved. APS2 and standard RELR tables can coexist.

RELR address/bitmap tables support both standard `DT_RELR`/`DT_RELRSZ`/
`DT_RELRENT` and Android's older `DT_ANDROID_RELR`/`DT_ANDROID_RELRSZ`/
`DT_ANDROID_RELRENT` tags. Both retain `relr` slot provenance and the original
record file offsets. Repeated declarations and mixtures of the two tag
families are refused instead of choosing, combining or applying tables twice.

A `COPY` relocation writes as many bytes as the image's own dynamic symbol
records, and a TLS descriptor relocation writes two words. A slot outside
those bytes keeps its stored word, so a non-PIE executable that copies `stdout`
or `environ` into `.bss` still lists its `init_array` targets as `raw`. When a
`COPY` symbol's size cannot be read, or the `COPY` sizes add up to more than
the file's byte count, relocation coverage is unknown and stored words are
`unresolved`.

Section `REL` / `RELA` tables are applied to slots that no dynamic relocation
covers. When such a table is skipped for an unexpected entry size, cannot be
read, or lies past the record budget, every slot it could reach that has no
relocation found is `unresolved`, and a `.ctors` slot is not dropped as a
sentinel. A section record that writes only part of a slot, starts inside it,
or repeats it also leaves the slot `unresolved`. In a linked image, a section
`COPY` record covers the size that its table's linked symbol records, as a
dynamic one does. When that symbol was not read, or the section `COPY` sizes
add up to more than the file's byte count, the table counts as not fully read.
A record that writes memory with no file bytes, such as zero-fill `.bss`,
changes only the slots it overlaps in memory, provided its extent is known: a
kind with a fixed width, or a sized `COPY`. A record of any other kind there
leaves its table not fully read. In a relocatable object a
table reaches only the section named by its `sh_info`. The relocation offsets for
a compressed section, such as `.debug_info` from `gcc -g -gz`, refer to its
uncompressed data, so REA skips that relocation table. Coverage can still be
complete when the compressed section has no initializer slots. If it contains
initializer slots, REA omits them and reports incomplete coverage. In a linked
image, a relocation section without `SHF_ALLOC`
(such as one kept by `--emit-relocs`) was already applied by the static
linker, so the slot's stored word is used rather than applying the record
again.

When a slot's section relocation has an unknown width, as with `R_MIPS_32`
or `R_PPC_ADDR32`, coverage is `unknown`. A limitation counts the affected
slots. A reference to an undefined symbol keeps its `unresolved_import`
status and any observed import name. Other affected slots are `unresolved`.

Relocation ownership follows virtual addresses in linked images and section
identity plus offset in relocatable objects. Distinct slots that share source
file bytes keep independent values and overlap checks; a write to one does not
relocate or invalidate the other.

ELF symbols using `SHN_XINDEX` get their actual section from the uniquely
linked `SHT_SYMTAB_SHNDX` table. Missing, conflicting, compressed or malformed
companions leave affected symbols unresolved with incomplete coverage; ordinary
symbols remain available. Extended section numbers stay distinct from equally
numbered special markers. `SHN_ABS` values have no section-relative file mapping,
and tentative `SHN_COMMON` values are not treated as allocated addresses.

An absolute relocation against an `STT_GNU_IFUNC` symbol is `unresolved`: the
symbol value is the resolver, and the loader stores whatever the resolver
returns.

On 32-bit ARM (ELF `EM_ARM` and Mach-O `CPU_TYPE_ARM`), bit 0 of a function
pointer selects Thumb state. `value_va` keeps the pointer as stored, while
`value_file_offset` and `section` describe the code address with that bit
cleared. A Mach-O symbol is matched at either address.

ARM compilers store constructor addresses in object files through
`R_ARM_TARGET1`, whose meaning the linker chooses. REA reads it as
`R_ARM_ABS32`, the usual linker default, and `limitations` says so when it set
a listed address. A link with `--target1-rel` stores a relative offset instead.

In a relocatable object (`ET_REL`) every section starts at address 0. Slot
and value addresses are offsets inside the named section, and a limitation
says so.

Mach-O pointer slots are decoded through chained fixups or `LC_DYLD_INFO`
opcodes for linked little-endian arm64 and x86-64 images. Other linked images,
including 32-bit ones, have no fixup decoder here: their stored word is used
only when the image declares no `LC_DYLD_INFO` bind stream, and a pointer slot
is `unresolved` otherwise. Legacy external relocations (`LC_DYSYMTAB`
`nextrel`) are not decoded, so they make an otherwise raw pointer slot
`unresolved` in any image. In an object file (`MH_OBJECT`), each section's own
relocation entries set the slot: a pointer-width `UNSIGNED` entry against a
defined symbol gives `symbol_addend`, one against an undefined symbol gives
`unresolved_import`, a section-ordinal entry keeps the stored address, and any
other entry leaves the slot `unresolved`. An `arm64_32` image that declares a
64-bit header is rejected as malformed, since its pointers are four bytes.

REA omits `0` and `-1` as `.ctors` and `.dtors` list sentinels only when
the slot resolves as `raw`.
`-1` means all ones at the image's pointer width: `0xffffffff` in ELF32 and
`0xffffffffffffffff` in ELF64. A 64-bit slot holding `0xffffffff` is listed.
A stored zero in an initializer array is listed, so the array length stays
visible.

Check `resolution` before filtering out zero addresses. In an ELF relocatable
object, a `.ctors` entry with `resolution: "symbol_addend"`, `section.name`
equal to `.text` and `value_va: "0x0"` points to the start of that section.
REA keeps this entry even when the same list contains raw zero sentinels.

## Paging and limits

Each APS2 table's compressed input and decode-work allowance is bounded by
`max_structure_bytes` in `inspect_native_initializers` (default 16 MiB, up to
512 MiB; callers without `max_structure_bytes`, such as JNI and IL2CPP loaders,
keep the 16 MiB fixed allowance). Before group expansion, the declared count
multiplied by the equivalent unpacked REL/RELA record width must fit the
budget. This bounds interpretation work even when a tiny group encodes millions
of records; it is separate from retained pointer-index and result limits.
Decoding yields within groups for cancellation. Only zero linker padding is
accepted after the declared records.

`offset` and `limit` page the ordered list (default limit 64, maximum 4096).
`coverage.examined_entries` counts every slot read, including omitted
sentinels, and `total_entries` (the listed entries) is set when the inventory
is complete. At most 65536 slots are examined. Any gap makes `status`
`incomplete`, and `coverage.status` says which kind it is:

- `partial`: declared slots or names were examined but not reported. Examples
  are the 65536-slot budget, an array that is compressed, not file-backed,
  has no size tag or has trailing bytes, and a name over the 1024-byte budget.
- `unknown`: whether the listed facts are complete cannot be determined.
  Examples are unknown relocation, fixup, symbol or mapping coverage, a
  duplicate dynamic tag and a `PT_DYNAMIC` without `DT_NULL`.

When both kinds occur, `coverage.status` is `unknown`.

ELF symbol names come from at most 65536 symbols across all `SHT_SYMTAB` and
`SHT_DYNSYM` tables together, and section `REL` / `RELA` relocations from at
most 1048576 records across all relocation sections together. Mach-O object
sections likewise stop relocation scanning after 1048576 records across all
sections; slots whose relocations were not read are listed as unresolved.
Mach-O symbol names come from at most 65536 symbols across all `LC_SYMTAB`
commands together; a repeated `LC_SYMTAB` over the same ranges is ignored with
a limitation. Reaching any of these budgets makes the report `incomplete` with
a limitation.

A symbol name that cannot be read, because its string table is missing, its
offset lies outside the table, or its terminator cannot be established, is
reported as no name. It makes coverage `unknown` with a counted limitation.
Name offset 0 is the empty name. When the name crosses the byte budget, a
NUL at the end of the table establishes a terminator without a longer scan.
A name withheld in this way makes coverage `partial` when a collected
initializer needs it. A long name that does
not label a collected initializer does not widen coverage.

ELF sections marked `SHF_COMPRESSED` are not decoded as initializer slots,
symbols, names or relocation records. Affected facts remain unresolved and
coverage is incomplete; other readable tables remain available. An explicit
`DT_SYMTAB` must identify the decoded symbol table used for dynamic relocations.

The dynamic relocation tables are read in steps that yield to other work and
observe cancellation, so a large `DT_RELR` table does not block the server.

`limitations` lists the standing limitations, then at most 24 distinct
observations from the image. Reasons a crafted table can repeat per row, such
as symbol names over the 1024-byte budget or relocation sections with an
unexpected entry size, are reported once with a count, and observations past
the 24-note budget are counted in one closing line. The list never exceeds 40
lines.

The selected file is limited to 64 MiB by default (`max_file_bytes`, 512 MiB
maximum). Malformed headers, multiple `PT_DYNAMIC` segments and truncated
dynamic sections fail without partial success.

This inspection does not prove that a listed address runs, and file order is
not the runtime order: `DT_FINI` is listed before `fini_array`, while the
dynamic linker runs `fini_array` first, and `.ctors` runs in reverse order. A
missing tag or section is observed absence of that declaration, not proof that
no code runs before `main`.

Legacy Mach-O bind lookup examines at most 4096 candidate runs per query and
at most twice the file byte count across the decoded image's queries. These
resource allowances bound sparse, overlapping run descriptions without expanding
them into per-address objects. Exhaustion leaves pointer applicability unresolved
and the report incomplete. Bind-stream parsing and initializer batches yield so
other requests and cancellation can run.
