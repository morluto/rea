# Amiga Hunk executables

`inspect-artifact` and `extract-artifact` check the first big-endian longword
for `0x000003F3` (a load file) or `0x000003E7` (an object file), regardless
of filename. A file ending immediately after either word yields an
`amiga-hunk` inventory with a `truncated` limitation and unknown format
coverage. Three bytes alone cannot identify either format.

Recognition also checks the header fields available before the file ends.
For example, a load header with an empty resident library list and a
zero table size fails recognition even if the file ends before the first
hunk number. The reader works on local bytes only: it does
not run the program, apply relocations, or change the file. The container
does not name a CPU. Motorola 68000 is the usual machine, and that fact has
to come from outside the file.

## Load files

A load file starts with `HUNK_HEADER`. The header lists resident library
names, a hunk table size, the first and last hunk numbers, and one size
longword per hunk. Bits 31-30 of a size longword select memory:

| Bits | Memory   |
| ---- | -------- |
| `00` | any      |
| `01` | chip     |
| `10` | fast     |
| `11` | extended |

Extended memory consumes the next longword as raw memory flags. Bits 29-0
are the size in longwords.

Each hunk is then a block: `HUNK_CODE` (`0x3E9`), `HUNK_DATA` (`0x3EA`) or
`HUNK_BSS` (`0x3EB`), followed by relocation tables (`HUNK_RELOC32`,
`HUNK_RELOC32SHORT`, `HUNK_DREL32`), optional `HUNK_SYMBOL` and `HUNK_DEBUG`
blocks, and `HUNK_END`. Memory bits 30-31 are ignored when identifying a
load-file block; load-file memory comes from the header size word. Bit 29
marks an advisory record: its length-prefixed opaque payload is skipped
without consuming a hunk, even when the remaining bits name a code block.
Bounded file-level `HUNK_DEBUG` records are accepted before, between, or after
load hunks. Their following `HUNK_SYMBOL` and `HUNK_END` records form a debug
group; its symbols and debug presence are not assigned to a load hunk.
In a load file, `HUNK_DREL32`
(`0x3F7`) uses the same 16-bit count, target and offset words as
`HUNK_RELOC32SHORT`, padded to a longword. The kind stays `drel32`.
`HUNK_RELOC32` uses 32-bit words.

In a load file, a relocation can target any slot below the header's hunk
table size. Slots outside the first-to-last hunk range are recorded as
target numbers with no corresponding body in this file.

The root `format_metadata` (`kind: "amiga-hunk"`, `file_kind: "load"`)
reports resident libraries, the table size, the first and last hunk, and one
record per hunk:

| Field                         | Meaning                                                          |
| ----------------------------- | ---------------------------------------------------------------- |
| `index`                       | Hunk number from the header (`first` plus the table index)       |
| `type`                        | `code`, `data` or `bss`, or null when the body was not reached   |
| `memory`                      | `any`, `chip`, `fast` or `extended`                              |
| `extended_flags`              | Raw flags longword when memory is extended; otherwise null       |
| `declared_longwords`          | Declared size; null when an object hunk's size word is missing   |
| `stored_longwords`            | Longword count in the hunk block, including BSS                  |
| `stored_bytes`, `file_offset` | File range, null for BSS or a cut payload                        |
| `name`                        | The `HUNK_NAME` before the hunk, or null                         |
| `relocations`                 | Counts per kind and target hunk. Offsets are not kept            |
| `symbols`                     | Names and offsets. A name ends at the first NUL                  |
| `debug`, `debug_longwords`    | Debug presence and longwords read from completed debug payloads. |

## Entries

`hunk-<n>-code.bin` and `hunk-<n>-data.bin` are the stored bytes. `n` is the
header hunk number. `source_location` is that range. Entry metadata
(`kind: "amiga-hunk-entry"`) records the hunk number, role, memory, raw
`extended_flags` (null unless memory is extended), and the declared and
stored sizes.

A BSS hunk has no stored bytes and no entry. Its size stays in the hunk
record. A header may allocate more longwords than the block stores; the
loader zero-fills the tail, so that is not a limitation. A block that stores
more than its header allocates is a `size-mismatch` limitation, and the entry
still contains the stored bytes when they fit in the file.

### Check whether a partial load file contains the code

`stored_longwords` comes from the block's size word. A nonzero count
alone cannot tell you whether the file contains those bytes. Check
`stored_bytes` and `file_offset` in the hunk record.

For example, suppose hunk 0 declares three longwords and its code block
specifies two. The payload starts at offset 32. Both cuts below report
`stored_longwords: 2` and `unknown` coverage.

- At 36 bytes, only half the payload is present. Both range fields are
  `null` and inventory omits `hunk-0-code.bin`.
- At 40 bytes, the payload is complete. Inventory lists all eight bytes
  at offset 32 even though `HUNK_END` is missing.

Recover the original file when the payload is cut. The loader's zero
fill applies only to the third longword in this example.

## Object files

An object file starts with `HUNK_UNIT`. The reader lists each unit's name and
the hunks inside it. Hunk numbers restart at 0 in each unit. Memory flags
come from the code, data or BSS block type. When both memory bits are set,
the next longword is the raw memory flags. An object file's `HUNK_DREL32`
uses 32-bit words. Each hunk record carries `unit`, the index of the unit it
belongs to (`null` in a load file). Object files are listed only: they
produce no entries, and neither `hunk-<n>-*.bin` nor a per-unit file is
extracted. A walk that stops inside a unit, for example at `HUNK_EXT`, keeps
the units and hunks read so far in metadata.

For example, run `rea inspect-artifact two.o --detail complete --json`
on an object with two units that each contain one four-byte code hunk.
In the `inventory_artifact` substep, the root occurrence's
`format_metadata.hunks` contains both records.

| Unit   | `unit` | `index` | `stored_bytes` |
| ------ | ------ | ------- | -------------- |
| First  | 0      | 0       | 4              |
| Second | 1      | 0       | 4              |

Keep the pair `(unit, index)` when indexing these records. Using
`index` alone would overwrite the first hunk. Both can be present with
complete coverage and only the root occurrence. A load file with the
same two payloads starting at hunk 0 instead has `unit: null` on both
rows and separate `hunk-0-code.bin` and `hunk-1-code.bin` entries.

## Open a code hunk as m68k

Relocations are reported and not applied. Hunks stay separate. Extract one
code hunk, then open that file as a raw big-endian m68k image. File offset 0
of the extracted hunk is mapped at `entry_point`. Choose an even address.

```sh
rea inspect-artifact ./program.hunk --detail complete --json
rea extract-artifact ./program.hunk --json
rea function /absolute/path/to/hunk-4-code.bin 0x1000 --target-format raw-binary --architecture m68k --entry-point 0x1000 --provider ghidra --json
```

Choose the code file by its header index. In the `inventory_artifact`
substep, find the entry with `type: "code"` in the root's
`format_metadata.hunks`. For example, if `first_hunk` is 3 and a data
hunk precedes the code, the code has `index: 4`. Look for
`hunk-4-code.bin` in the extraction result's `artifacts[].relative_path`
and use that path under `output_root` for `function`.

Check `bytes_written` against `stored_bytes`. If that code hunk declares
four longwords but stores one, the extracted file contains four bytes.
The loader would supply the remaining twelve bytes as zeros. The raw lane
does not read a Hunk header or a vector table. Windows Ghidra P0 admits raw
images only for `6502` and `arm`.

## Limits

Amiga Hunk inventory stops at fixed allowances: 64 MiB for the file, 1024
hunks (and 1024 object units), 65536 relocations in one hunk, 65536 relocation records (distinct kind and target pairs) across the file (a separate relocation-record allowance), and 65536 bytes of resident-library,
hunk, symbol and object-file unit names. A hunk range above the allowance
fails as a fixed ceiling when at least four bytes per declared hunk remain
after the header. The reader checks this minimum before decoding size words
and their optional extended memory flags. With fewer bytes, the inventory
reports `truncated` with unknown coverage and retains the rows it decoded up
to the hunk allowance. This release has no runtime override. `artifact_limits.expanded_bytes`
does not apply: each entry is a stored range of the file.

## Limitations

Coverage is `complete` only when the walk finishes with no limitations.
Anything else leaves coverage `unknown` and keeps the facts that still hold:

- a truncated structure;
- an unknown block type (the walk stops, and the detail names the offset);
- a hunk without `HUNK_END`;
- a block that stores more longwords than the header allocates
  (`size-mismatch`; a smaller stored size is the loader's zero-filled tail
  and is not a limitation);
- a load-file relocation whose target is at or above the hunk table size,
  an object-file relocation whose target is outside its unit, or a
  relocation whose offset does not fit in the hunk;
- trailing bytes after the last hunk;
- nonzero bytes after the NUL that ends a library, unit, hunk or symbol name
  (one entry counts them all and gives the first offset);
- a header problem (first hunk after last, a block past the listed hunks, or
  the file ending before every listed hunk);
- a relocation, symbol or end block with no open hunk.

## What this does not do

The reader does not link hunks into one image, run the program, name a CPU,
decode `HUNK_EXT` external references, or treat a debug hunk as source.
