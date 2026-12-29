# PlayStation executables

`inspect-artifact` and `extract-artifact` read a PlayStation executable
(PS-X EXE) offline, such as `SLUS_000.01` or `PSX.EXE` copied out of a disc
image. The file name does not matter. Recognition reads the eight-byte magic
`PS-X EXE` at offset 0. A file that ends inside the magic after at least
`PS-X` is recognized as well. When a recognized file contains fewer than 2048
bytes, the reader reports a truncated header with the available and required
byte counts.

Nothing is executed, decompressed or patched. A size disagreement is reported
and left unchanged.

## What the root reports

Root `format_metadata` (`kind: "psx-exe"`) holds the header fields as stored:

- `file_bytes`: the file length.
- `initial_pc` (`0x10`) and `initial_gp` (`0x14`). A GP of zero commonly
  means the executable sets it itself.
- `text`: `address` (`0x18`), where the loader copies the bytes from file
  offset `0x800`, and `size` (`0x1C`).
- `data` (`0x20`, `0x24`) and `bss` (`0x28`, `0x2C`), each an `address` and
  `size`. The data range is usually zero because data ships inside the text.
- `stack`: `base` (`0x30`) and `offset` (`0x34`). For a nonzero base,
  `initial_sp` keeps the low 32 bits of their sum. For example, a base of
  `0x801FFF00` and a stored offset of `0xFFFFFF00` give `0x801FFE00`.
  An offset of `0x7FE00100` with the same base wraps the result to zero.
  Preserve that numeric zero when reading the JSON. Only a zero **base**
  produces `initial_sp: null`, meaning the loader keeps its own stack
  regardless of the offset.
- `region_marker`: text from `0x4C` up to the first NUL. The reader replaces
  each byte outside printable ASCII (`0x20` through `0x7E`) with `?`.
  For example, `41 3f 42` and `41 ff 42` both display as `A?B`, while
  `41 00 42` displays as `A`. To distinguish a literal question mark
  from a replacement, check the bytes at `0x4C` in the extracted
  `header.bin`.
  `region` is `north-america`, `japan` or `europe` when the marker is one of
  the three licensed region strings, and null otherwise.
- `declared_file_bytes` (`0x800` plus the text size) and `size_agrees`,
  whether the file length equals it.

`SYSTEM.CNF` boot entries are not read; extract the executable from the disc
image and inspect it on its own.

## Members

| Path         | Holds                                                        |
| ------------ | ------------------------------------------------------------ |
| `header.bin` | The 2048-byte header                                         |
| `text.bin`   | The text image from `0x800`. Omitted when its length is zero |

Each member's `format_metadata` (`kind: "psx-exe-entry"`) records `role`
(`header` or `text`) and `load_address`, the RAM address of the member's
first byte (null for the header). Both are stored ranges and count toward
`artifact_limits.expanded_bytes`.

### When extraction yields only the header

Run `rea inspect-artifact ./PSX.EXE --detail complete --json` and check
`file_bytes` and `text.size` in the root metadata. The length of
`text.bin` is the smaller of `text.size` and `file_bytes - 2048`.
A zero result omits the member entirely.

| `file_bytes` | `text.size` | Extraction after `header.bin`                                     |
| ------------ | ----------- | ----------------------------------------------------------------- |
| 2048         | 2048        | No member. All declared text is missing.                          |
| 2052         | 2048        | A four-byte `text.bin`. The remaining 2044 bytes are missing.     |
| 4096         | 0           | No member. All 2048 trailing bytes lie outside the declared text. |

All three cases report unknown inventory coverage. Recover a longer capture
for the first two. In the last case, preserve the original file to examine
the trailing bytes separately.

## Limitations

Coverage is `complete` only when nothing below applies. Otherwise coverage is
`unknown` and a limitation names the cause:

- The file ends before the declared text does. The limitation names the
  offset where the file ends, and `text.bin` holds only the bytes present.
- The file continues past the declared text. The limitation names the offset
  where the extra bytes begin; they are not part of `text.bin`.
- The text size is not a multiple of 2048 bytes, the sector size the BIOS
  loader reads.
- Reserved header bytes at offsets `0x38` through `0x4B` contain nonzero
  values. The limitation gives their count and the first affected offset.
  Any available `header.bin` and `text.bin` members remain readable.

There is no fixed size ceiling. Only the header is parsed. Inventory still
reads the stored members, including `text.bin`, to hash them.

## CLI

```sh
rea inspect-artifact ./SLUS_000.01 --detail summary --evidence_output psx-evidence.json --json
rea extract-artifact ./SLUS_000.01 --json
```

## Opening the text image

Before using the declared entry point, find `text.bin` and subtract
`text.address` from `initial_pc` to get the byte offset. Check that the
offset is zero or greater and `initial_pc` is divisible by four. The offset
plus four must be at most the member's `source_location.length`, which
counts the captured bytes. The header's `text.size` gives the declared length.

For example, a load address of `0x80010000` and an entry point of
`0x80010080` give offset 128. The capture needs at least 132 bytes to
include that instruction. Obtain the complete executable if the capture
ends before all four bytes.

In a loader that accepts raw little-endian MIPS R3000A images, map `text.bin`
at `text.address` and start at `initial_pc` if the instruction is present.
Set GP to `initial_gp` when it is non-zero. REA's `raw-binary` does not admit MIPS,
and the MIPS Ghidra lane admits ELF images, so REA does not disassemble
this image. First-party PS1 analysis is discussed in
[#4138](https://github.com/morluto/rea/issues/4138).

## Verification scope

Synthetic executables cover every header field, a licensed and an unlicensed
region marker, a zero stack base, a file shorter and longer than the declared
text, an unaligned text size, a header-only file, a truncated header, and the
expanded-bytes allowance. No commercial executable was used.
