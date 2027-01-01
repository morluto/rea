# uClinux bFLT flat executables

`inspect-artifact` and `extract-artifact` recognize a uClinux flat executable
by its `bFLT` magic, regardless of filename. These files come from no-MMU
embedded Linux systems (Cortex-M, ColdFire, Blackfin, RISC-V nommu). The
reader works on local bytes only: it does not run the program or apply its
relocations, and it does not change the file.

The root is an archive with unknown executable architecture. The flat header
does not name a CPU, so the target architecture must come from elsewhere,
such as the firmware image or the kernel configuration.

## Header facts

The 64-byte header is big-endian. Its offsets count from the start of the
file as the loader sees it, header included. The root `format_metadata`
(`kind: "bflt"`) reports:

| Field                                  | Meaning                                                                                                                                                                                                                                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `revision`                             | 4 (`FLAT_VERSION`) or 2 (`OLD_FLAT_VERSION`); others are kept                                                                                                                                                                                                                                     |
| `entry`                                | Offset of the first instruction                                                                                                                                                                                                                                                                   |
| `data_start`, `data_end`, `bss_end`    | Segment boundaries; `text_size`, `data_size`, `bss_size` follow                                                                                                                                                                                                                                   |
| `stack_size`                           | Requested stack size                                                                                                                                                                                                                                                                              |
| `reloc_start`, `reloc_count`           | Relocation table position and entry count                                                                                                                                                                                                                                                         |
| `flags`, `flag_names`, `unknown_flags` | `ram`, `gotpic`, `gzip`, `gzdata`, `ktrace`, `l1stk`; other bits stay in `unknown_flags`                                                                                                                                                                                                          |
| `build_date`, `build_date_iso`         | Revision 4 build time, or null when zero                                                                                                                                                                                                                                                          |
| `compression`, `inflated_bytes`        | `none`, `gzip` or `gzdata`, and the inflated body size                                                                                                                                                                                                                                            |
| `relocations`, `relocations_truncated` | The first 64 relocation offsets                                                                                                                                                                                                                                                                   |
| `out_of_range_relocation_count`        | Revision 4 entries past the end of bss, measured from the byte after the header; null for revision 2, when entries exist but that end is not established, or when entries exist but the table is not read (it starts before `data_end`, runs past the image, or the gzip body cannot be inflated) |

## Segments

Each segment is one extractable entry (`kind: "bflt-segment"`):

- `text.bin`: image bytes `[0, data_start)`, header included. `entry` is a
  file offset into this image. Revision 4 relocation offsets count from the
  first byte after the header, and the loader accepts them through the end
  of bss. For ARM M-profile targets, open it as `raw-binary` with
  `architecture: "arm"`, an `architecture_variant`, `base_address` at the
  load base and `entry_point` at that base plus `entry`; for other CPUs,
  `raw-binary` maps offset 0 at `entry_point` and starts analysis in the
  header rather than at `base + entry`.
- `data.bin`: `[data_start, data_end)`.
- `relocations.bin`: the complete relocation table, `reloc_count` big-endian
  32-bit values. Revision 4 values are offsets from the first byte after the
  header.

Stored segments keep their file range as `source_location`. Segments that
exist only after inflation have no file range; `image_offset` gives their
position in the inflated image.

### Find a relocation outside the inline sample

When `relocations_truncated` is true, the inline list can omit the entry
that caused a range warning. For a readable revision 4 table,
`out_of_range_relocation_count` checks all the relocation words.

For example, take a file with `bss_end: 96` and 65 relocations. The first
64 words are zero and the last is 36. The limit relative to the end of
the 64-byte header is 32, so the count is 1 even though every inline
value is zero.

Run `rea extract-artifact ./app.bflt --json` and locate
`relocations.bin` in the output. In this example the file is 260 bytes
long. The word at byte offset 256 is `00 00 00 24`, or 36 in big-endian
order. This offset is relative to the extracted table.

### Account for gaps between segments

All three entries can be present even when their bytes cannot reproduce
the file. Run `rea inspect-artifact ./app.bflt --detail complete --json`
and check the inventory substep's `coverage` and `limitations`.

Consider an uncompressed revision 4 file with `data_start: 80`,
`data_end: 88` and one relocation. Both layouts below yield 80 bytes of
text, 8 bytes of data and a 4-byte relocation table.

| `reloc_start` | File bytes | Container entry coverage |
| ------------- | ---------- | ------------------------ |
| 88            | 92         | `complete`               |
| 92            | 96         | `unknown`                |

In the second file the limitation reports four unmapped bytes at
`0x58`. Preserve bytes 88 through 91 from the original file before
appending `relocations.bin` to the text and data. Concatenating the three
entries alone moves the table four bytes earlier than the header says.

## Compressed bodies

Read `compression` to identify the stream REA tried to decode.
`flag_names` lists all stored bits. For example, flags `0x0D` at offset
36 report `ram`, `gzip` and `gzdata` together.

- In revision 4, `gzip` takes precedence. REA starts at byte 64. If that
  stream is unreadable, the reader exposes `compressed-body.gz` without
  retrying at `data_start`. Check `inflated_bytes` and the limitations
  before treating `compression: "gzip"` as a successful decode.
- In revision 2, the same bits give `compression: "none"`. A stored body
  can yield both `text.bin` and `data.bin` with complete inventory coverage.

With `gzip`, the gzip stream starts right after the header. With `gzdata`,
text is stored and the stream starts at `data_start`. The
[Linux loader](https://github.com/torvalds/linux/blob/v6.12/fs/binfmt_flat.c)
inflates one stream and ignores what follows, so the reader decodes only the
first gzip member. It also checks the member's CRC-32 and length, which the
loader does not. Bytes after the member, such as flash padding or a second
member, are not part of the image. The segments that the first member holds are
still served, a limitation gives the count and file offset of the remaining
bytes, and coverage is `unknown`.

The reader inflates the stream in memory under `artifact_limits.expanded_bytes`
(by default 500 times the file size, at least 256 MiB), capped at a fixed
128 MiB in-memory inflation ceiling. When the stream exceeds the active limit
or cannot be inflated, the header facts are still reported, coverage is
`unknown`, a limitation names the cause, and the stored bytes are served as
`compressed-body.gz` (plus `text.bin` for `gzdata`).

Use `inflated_bytes` to measure the output of the compressed stream.
To size the extracted files, check the segment lengths instead. For
example, consider a revision 4 executable with 16 bytes of code after
the header, eight bytes of data and one four-byte relocation.

| Compression | Stream starts at | `inflated_bytes` | `text.bin` length |
| ----------- | ---------------- | ---------------- | ----------------- |
| `gzip`      | 64               | 28               | 80                |
| `gzdata`    | 80               | 12               | 80                |

Both versions yield 92 bytes across the three extracted files. In both,
`data.bin` starts at `image_offset: 80` and has a null `source_location`.
Seeking to byte 80 of the original `gzdata` file reaches the gzip header.
Read the extracted `data.bin` from byte zero for the data itself.

For revision 4 `gzdata`, check `data_start` before looking for the stored
stream. For example, with 16 bytes of text after the 64-byte header, the
stream starts at offset 80. Damage to its gzip magic leaves `text.bin` and
`compressed-body.gz` available. If the header instead declares
`data_start: 16`, the offset falls inside the header. REA skips inflation
and lists no segments. Both cases report `inflated_bytes: null` and
`unknown` coverage, so read the limitations to distinguish them.

## Limits and limitations

The reader admits files up to a fixed 128 MiB, as the DfuSe and Intel HEX
readers do. Only a missing magic or a header shorter than 64 bytes refuses
the file. A header cut short, including a file that ends inside the magic, is
reported as truncated with its available and required byte counts. Other
problems become limitations beside the facts that still hold:

- an unknown revision, reported with the revision 4 layout;
- revision 2, whose loaders ignore stored flags and whose relocation entries
  pack a segment type beside an offset whose bit order and base segment
  depend on the target CPU; entries are listed as stored and not
  range-checked;
- inconsistent `data_start` and `data_end`, which leaves both segments
  unavailable;
- a data segment past the image, which leaves coverage unknown. A complete
  code segment is still available as `text.bin`;
- an entry point outside text, or `bss_end` before `data_end`, each leaving coverage unknown;
- a relocation table starting before the end of the data segment or ending past the
  image leaves coverage unknown. Complete text and data segments remain
  available;
- more than 64 relocations, where the inline list is truncated and
  `relocations.bin` keeps the full table.
