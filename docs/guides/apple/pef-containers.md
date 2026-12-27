# Classic Mac OS PEF containers

`inspect-artifact` and `extract-artifact` recognize a Classic Mac OS Preferred
Executable Format (PEF) container under any filename when the leading 8 bytes
match the ASCII signature `Joy!peff` (`0x4a 0x6f 0x79 0x21 0x70 0x65 0x66
0x66`).

REA reads the container offline per Mac OS Runtime Architectures Chapter 8. All
multi-byte header, section, and loader fields are big-endian. REA reports the
40-byte container header, 28-byte section headers, section names, and Code
Fragment Manager (CFM) loader tables, and serves stored sections as positional
byte ranges. Pattern-initialized data (`pidata`) is not expanded, relocations
are not applied, and code is not executed.

```sh
rea inspect-artifact ./ClassicApp.pef --json
rea extract-artifact ./ClassicApp.pef --json
```

## Recognize a cut signature

Even a file of 4 to 7 bytes can produce an `apple-pef` diagnosis if all
its bytes match the start of `Joy!peff`. For example, `Joy!pef` qualifies
but `Joy!px` contradicts the signature. This check applies when the file
itself ends there, not when a reader samples only part of a longer file.

For the seven-byte example, `inspect-artifact --json` reports
`details.failure_kind` as `truncated` and `details.field` as `header`.
The 40 in `details.required_bytes` is the size of the whole container
header. Recover the complete file before inspecting its sections.

## Container header

Root `format_metadata` has kind `apple-pef` and records:

| Field                                                   | Meaning                                                                                                |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `tag1`, `tag2`                                          | Container magic fields (`Joy!`, `peff`)                                                                |
| `architecture`                                          | 4-character printable ASCII code (`pwpc`, `m68k`, or raw printable code), or null when non-printable   |
| `architecture_hex`                                      | 8-character lowercase hex when `architecture` is not `pwpc` or `m68k`; null for standard architectures |
| `format_version`                                        | Declared PEF format version (standard `1`; other values record a limitation)                           |
| `date_time_stamp`                                       | Seconds since `1904-01-01T00:00:00Z` (Mac HFS epoch)                                                   |
| `date_time_stamp_iso`                                   | Converted UTC ISO-8601 timestamp, or null when `date_time_stamp` is `0`                                |
| `old_def_version`, `old_imp_version`, `current_version` | Fragment compatibility and implementation versions                                                     |
| `section_count`, `inst_section_count`                   | Total section headers and instantiated section count                                                   |
| `reserved_a`                                            | Reserved header word (non-zero values record a limitation)                                             |

## Section table

Each entry in `sections` describes one 28-byte `PEFSectionHeader`:

| Field                                        | Meaning                                                                                                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `index`                                      | Zero-based section index                                                                                                                                                 |
| `name`, `name_offset`                        | Section name from the section name table, or null when `name_offset` is `-1` or undecodable                                                                              |
| `default_address`                            | Preferred load address                                                                                                                                                   |
| `total_size`, `unpacked_size`, `packed_size` | Declared virtual, initialized, and stored byte lengths                                                                                                                   |
| `container_offset`                           | Byte offset of stored section data inside the container                                                                                                                  |
| `section_kind`, `section_kind_code`          | Mapped kind (`code`, `unpacked-data`, `pattern-initialized-data`, `constant`, `loader`, `debug`, `executable-data`, `exception`, `traceback`, or `unknown`) and raw code |
| `share_kind`, `share_kind_code`              | Sharing scope (`process`, `global`, `protected`, or `unknown`) and raw code                                                                                              |
| `alignment_power`, `alignment_bytes`         | Power-of-two alignment exponent and computed byte alignment (null above 2^52)                                                                                            |
| `in_bounds`                                  | True when `packed_size === 0` or `container_offset + packed_size <= fileSize`                                                                                            |

Out-of-range sections remain listed in metadata and entries with a truncation
limitation and are refused on `open()`.

### Interpret an in-bounds section with conflicting sizes

`in_bounds` checks whether the stored bytes fit in the file. Check the
section kind and the size fields separately before using those bytes as
a memory image.

For example, these sections all have `packed_size: 4` at file offset 80.
Each has `in_bounds: true` in an 84-byte container and supplies a four-byte
member. The other sizes explain why the limitations differ.

| Section kind               | `unpacked_size` | `total_size` | Interpretation                                                                         |
| -------------------------- | --------------- | ------------ | -------------------------------------------------------------------------------------- |
| `code`                     | 4               | 8            | The extra virtual space alone causes no limitation.                                    |
| `code`                     | 8               | 8            | The stored and initialized lengths disagree.                                           |
| `pattern-initialized-data` | 8               | 8            | A shorter stored length is allowed. REA reports that it leaves the opcodes unexpanded. |
| `pattern-initialized-data` | 8               | 4            | REA also reports that the initialized data exceeds the declared virtual size.          |

## CFM loader tables

Find the first section with `section_kind: "loader"` or
`section_kind_code: 4`. REA reads only this loader section, even if
another one has a complete header.

Check both `in_bounds` and `packed_size`. For example, a 55-byte loader
section can lie entirely inside the file but fall one byte short of the
56-byte `PEFLoaderInfoHeader`. The root then reports `loader: null` even
if a second section contains a valid loader. Check the limitations before
drawing conclusions about missing imports or exports.

When decoded, `loader` identifies the selected section in `section_index`
and reports the following fields:

- Entry points: `main_section`/`main_offset`, `init_section`/`init_offset`,
  `term_section`/`term_offset` (`-1` when absent).
- `imported_libraries`: 24-byte records naming each shared library, version
  words, symbol range (`imported_symbol_count`, `first_imported_symbol`), raw
  `options`, decoded `option_names` (`weak`, `init-before`), and
  `unknown_options`.
- `imported_symbols`: 4-byte records with symbol name, `symbol_class`
  (`code`, `data`, `tvector`, `toc`, `glue`, or `unknown`), raw
  `symbol_class_code`, and `weak` flag (bit 7 of the class byte).
- `exported_symbols`: export key table lengths combined with 10-byte export
  records giving symbol name, `symbol_class`, `symbol_value`, and signed
  `section_index` (`-2` absolute, `-3` re-exported import, or container section
  index). For a re-export, `symbol_value` is a zero-based index into the
  imported symbol table. An index at or above `total_imported_symbol_count`
  leaves the export visible and makes coverage `unknown`.
- `omitted_imported_libraries`, `omitted_imported_symbols`, and
  `omitted_exported_symbols` record counts past the inline retention ceilings
  or truncated past the end of the loader section.

## Entries

| Path                                                                  | Bytes                                                                       |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `header.bin`                                                          | Container header, section header table, and section name table when present |
| `sections/<index>-<kind>.bin` or `sections/<index>-<kind>-<name>.bin` | Stored bytes of each section with `packed_size > 0`                         |

Code (`code`) and executable data (`executable-data`) sections are marked
`executable: true`. Pattern-initialized data (`pattern-initialized-data`)
sections are served as stored opcode bytes and record a limitation. Containers
with relocation sections (`reloc_section_count > 0`) record a limitation and do
not apply relocations.

## Limits

Two representation ceilings refuse a container; this release has no runtime
override for them:

| Allowance                             | Limit           | Unit     |
| ------------------------------------- | --------------- | -------- |
| The PEF section count allowance       | 256             | sections |
| The PEF loader section read allowance | 8388608 (8 MiB) | bytes    |

Inline loader arrays retain at most 256 imported libraries, 1024 imported
symbols, and 1024 exported symbols. Additional entries are counted in
`omitted_imported_libraries`, `omitted_imported_symbols`, and
`omitted_exported_symbols` and noted in coverage limitations.
