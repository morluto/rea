# DWARF compile units

`inspect_dwarf_units` / `inspect-dwarf-units` reads compile-unit headers and
the unit DIE from one selected local ELF, Mach-O, or PE image. It covers
DWARF 2 through 5, including compressed ELF sections. It does not execute the
image and does not require a disassembler.

```bash
rea inspect-dwarf-units /absolute/path/to/program --json
```

The CLI resolves relative paths against the caller's working directory; MCP requires an
absolute filesystem path. See the shared [caller-selected paths](../../reference/mcp-contracts.md#caller-selected-paths)
contract for the recorded selection:

```json
{
  "name": "inspect_dwarf_units",
  "arguments": { "path": "/artifacts/program" }
}
```

A universal Mach-O needs `architecture` (`x86`, `x86_64`, `arm`, `arm64`,
`arm64e`, or `arm64e.x1`). A CPU family with one slice is selected by its family
name; `arm64e` and `arm64e.x1` each read only a slice of that subtype, as
`lipo -thin` does. When several slices share the family, `arm64` reads the
`arm64` (or `arm64v8`) slice and `x86_64` the canonical `x86_64` slice, and a
value that matches no slice or several is refused. The same value is rejected
for every other image. A `.dSYM` bundle is not opened. Pass the DWARF file
inside the bundle.

## Observations

Each call returns the artifact path, SHA-256, and byte length, the container
`format`, and `sections` for `.debug_info`, `.debug_abbrev`, `.debug_str`,
`.debug_line_str`, and `.debug_str_offsets` when those sections are
file-backed. Section rows keep the stored name, file offset, stored size, and
`compression` (`none`, `zlib`, or `zstd`). ELF `SHF_COMPRESSED` zlib and zstd
payloads, and legacy GNU `.zdebug_*` and Mach-O `__zdebug_*` zlib payloads, are
decompressed within `max_decompressed_bytes` (default 256 MiB, at most 1 GiB, CLI
`--max-decompressed-bytes`), which budgets decompression across every compressed
section of the image, charging the larger of each section's declared
uncompressed size and compressed payload length (including failed attempts). A
declared size or cumulative charge above it fails the call with `details.limit`; because
sections decompress in turn, the refusal reports no `required_value`. Mach-O sections are read only from the `__DWARF` segment.
`omissions` gives one row per section name and reason, with a count when
several sections share it.

The request `offset` counts units from zero. For example, in a file with
three units, `--offset 1 --limit 1` selects the second. If that unit starts
29 bytes into decompressed `.debug_info`, `units[0].offset` is 29. To read
the third unit, pass `--offset 2` using `page.next_offset`. This works even
when compression leaves `units[0].file_offset` null.

`total_units` counts every framed unit in `.debug_info`. DWARF 5 keeps type
units there too. DWARF 4 stores them in `.debug_types`, which is not read, so
they are missing from the count. `page.next_offset` is
null when the page reaches that total. Each unit row gives its byte offset
inside decompressed `.debug_info`, DWARF version, unit
type when the header has one, address size, name, `comp_dir`, producer,
language code and DWARF 5 language name, `dwo_name`, `stmt_list`, and whether
`DW_AT_low_pc` is present. `file_offset` is null when `.debug_info` is
compressed. Per-unit decode problems are `issues`. The walk continues when the
unit length still frames the next unit.

## Distinguish an empty unit name from a missing one

Inspect `units[].name.state` before filtering compile units by source
file. A blank name in a text listing can represent three different
results from `inspect-dwarf-units --json`.

| Root DIE observation                         | `name.state` | `name.value` |
| -------------------------------------------- | ------------ | ------------ |
| `DW_AT_name` contains an empty inline string | `present`    | `""`         |
| The abbreviation declares no `DW_AT_name`    | `absent`     | `null`       |
| The abbreviation code has no definition      | `unknown`    | `null`       |

A single framed unit can give `complete` coverage in all three cases.
In the last case, check the unit's `issues` for `unknown_abbrev_code`.
The reader could not determine which attributes the DIE declares.

## Coverage and limits

`coverage.status` is `complete` when every framed unit was visited. Gaps inside
a visited unit stay in that unit's `issues`, so `complete` does not mean every
fact resolved. `partial` means a later length could not frame the next unit, a declared `.debug_info` could not be decoded, a further
`.debug_info` section was not read, or attribute decoding used up its shared
work allowance. Each form read and each `DW_FORM_indirect` hop costs one step
of that allowance; units read after it runs out report `decode_budget`. A `.dwo` object is `partial` because its
`.debug_info.dwo` is not read. An image whose `.debug_types` section stores bytes,
as `-gdwarf-4 -fdebug-types-section` writes, is also `partial`, and
`omissions` names the section. In an ELF object, a `.debug_info` outside a
section group is read before grouped copies. For an object built with
`-gdwarf-5 -fdebug-types-section`, the report lists the compile unit and counts
the grouped type-unit sections as further sections that were not read. `debug_info` is `absent` when this file declares
no `.debug_info`, or declares one that stores no bytes. The report then lists no units, and
coverage is `complete` unless type units were left unread. That does not establish that a separate debug file
is absent. For ELF and PE, the limitations then name
whether `.gnu_debuglink` was observed. `.gnu_debuglink` contents and GNU build-id
notes are not decoded here.

For example, run `rea inspect-dwarf-units program --limit 1 --json` on an
ELF file containing two DWARF 4 units. A problem in the first unit can
affect whether the second is reachable.

| First unit                                | `coverage.status` | `total_units` | `page.next_offset` |
| ----------------------------------------- | ----------------- | ------------- | ------------------ |
| Valid length, undefined abbreviation code | `complete`        | 2             | 1                  |
| Declared length runs past the section end | `partial`         | 0             | `null`             |

In the first case, `units[0].issues` reports `unknown_abbrev_code` and
`units[0].name.state` is `unknown`. Use `--offset 1` to read the second
unit. In the second case, `units` is empty and `coverage.reason` identifies
the failed length at section offset zero. Check that reason before
concluding the file contains no compile units.

Child DIEs, types, functions, line tables, and location expressions are not
read. An attribute pair with only one of its name and form zero becomes a unit
issue `abbrev_malformed`; an attribute list ends only with a pair whose name and
form are both zero. An unknown nonzero DWARF form becomes a unit issue that
names the form code.
`DW_AT_str_offsets_base` is applied to `strx` indexes in the same DIE
regardless of attribute order. `dwo_name` reads `DW_AT_dwo_name` and the GNU
`DW_AT_GNU_dwo_name`.

An ET_REL image (a `.o` file, a kernel module, or `ld -r` output) stores
placeholders in its relocated fields. The reader resolves the fields it reports
through the SHT_REL and SHT_RELA tables of `.debug_info` and
`.debug_str_offsets`: abbreviation offsets, `DW_AT_stmt_list`,
`DW_AT_str_offsets_base`, `DW_FORM_strp`, `DW_FORM_line_strp`, and the string
offsets that `DW_FORM_strx` and `DW_FORM_GNU_str_index` select. Each unit of an
`ld -r` output is then read with its own abbreviation table. File bytes are not
changed.

A field stays unresolved with the unit issue `unapplied_relocation` when its
record is not a plain absolute relocation of the field's width, when several
records cover it, or when its symbol is not defined in the section the field
refers to. Other fields in the unit are still read.

When a whole table cannot be decoded, the limitations name it. This applies to
SHT_CREL tables, MIPS64 compound relocations, machines without a known absolute
relocation, and malformed tables. The fields that depend on it stay unresolved.
The abbreviation offset then selects a table only when `.debug_abbrev` holds one
table. Otherwise `abbrev_offset` is null, the unit reports
`unapplied_relocation`, and its DIE is not read.

The [verification record](../../verification/dwarf-units-2026-10-31.md) lists the
compiled variants compared with a DWARF dumper.
