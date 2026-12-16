# PlayStation executables

`inspect-artifact` and `extract-artifact` read a PlayStation executable
(PS-X EXE) offline, such as `SLUS_000.01` or `PSX.EXE` copied out of a disc
image. The file name does not matter. Recognition reads the eight-byte magic
`PS-X EXE` at offset 0. A file that has the magic but ends before the
2048-byte header does is refused as truncated, and the refusal names the
offset where the file ends.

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
- `stack`: `base` (`0x30`) and `offset` (`0x34`). `initial_sp` is their sum,
  or null when the base is zero and the loader keeps its own stack.
- `region_marker`: printable ASCII from `0x4C` up to the first NUL.
  `region` is `north-america`, `japan` or `europe` when the marker is one of
  the three licensed region strings, and null otherwise.
- `declared_file_bytes` (`0x800` plus the text size) and `size_agrees`,
  whether the file length equals it.

`SYSTEM.CNF` boot entries are not read; extract the executable from the disc
image and inspect it on its own.

## Members

| Path         | Holds                                                       |
| ------------ | ----------------------------------------------------------- |
| `header.bin` | The 2048-byte header                                        |
| `text.bin`   | The text image from `0x800`. Omitted when the file has none |

Each member's `format_metadata` (`kind: "psx-exe-entry"`) records `role`
(`header` or `text`) and `load_address`, the RAM address of the member's
first byte (null for the header). Both are stored ranges and count toward
`artifact_limits.expanded_bytes`.

## Limitations

Coverage is `complete` only when nothing below applies. Otherwise coverage is
`unknown` and a limitation names the cause:

- The file ends before the declared text does. The limitation names the
  offset where the file ends, and `text.bin` holds only the bytes present.
- The file continues past the declared text. The limitation names the offset
  where the extra bytes begin; they are not part of `text.bin`.
- The text size is not a multiple of 2048 bytes, the sector size the BIOS
  loader reads.

There is no fixed size ceiling. Only the header is parsed. Inventory still
reads the stored members, including `text.bin`, to hash them.

## CLI

```sh
rea inspect-artifact ./SLUS_000.01 --detail summary --evidence_output psx-evidence.json --json
rea extract-artifact ./SLUS_000.01 --json
```

## Opening the text image

`text.bin` is little-endian MIPS R3000A code that loads at `text.address` and
starts at `initial_pc`. `raw-binary` does not admit MIPS, and the MIPS Ghidra
lane admits ELF images, so REA does not disassemble it. First-party PS1
analysis is discussed in [#4138](https://github.com/morluto/rea/issues/4138).
To read it in a loader that accepts a raw image, map `text.bin` at
`text.address` and start at `initial_pc`, with GP set to `initial_gp` when it
is non-zero.

## Verification scope

Synthetic executables cover every header field, a licensed and an unlicensed
region marker, a zero stack base, a file shorter and longer than the declared
text, an unaligned text size, a header-only file, a truncated header, and the
expanded-bytes allowance. No commercial executable was used.
