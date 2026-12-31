# Game Boy ROMs

`inspect-artifact` and `extract-artifact` read a Game Boy or Game Boy Color
cartridge ROM (`.gb`, `.gbc`) offline. The file name does not matter.
Recognition reads the boot logo at `0x104`: at least its first 24 bytes, the
half every boot ROM compares, must match. REA compares SHA-256 digests and
does not carry the logo bytes. A file shorter than `0x11C` bytes cannot
supply those 24 bytes, so the Game Boy reader cannot recognize it.

For a recognized image, distinguish two kinds of short capture:

- Below `0x150` bytes, inspection fails with `truncated` in the `header`
  field. The counts start at file offset zero. For example, a file ending
  at `0x140` has 320 bytes available and needs 336 to finish the header.
  Obtain the complete image before retrying.
- With a complete header but fewer bytes than the declared ROM size, REA
  returns the inventory with `unknown` coverage. `program.bin` contains
  only the bytes present in the file.

Nothing is executed, decompressed or patched. A checksum, logo or size
disagreement is reported and left unchanged.

## What the root reports

Root `format_metadata` (`kind: "game-boy-rom"`) holds the header at
`0x100..0x150`:

- `rom_bytes`: the file length.
- `entry_hex`: the four bytes at `0x100`, where the boot ROM hands over.
  `entry_jump_target` is the address of a `JP a16` there, after an optional
  `NOP`, or null.
- `nintendo_logo`: `match` or `top-half`. `top-half` means the first 24 bytes
  match and the rest do not. Recognition requires that first half, so a
  recognized image never reports `mismatch`. The Game Boy Color boot ROM
  compares only the first half; the original Game Boy compares all 48 bytes.
- `title_raw_hex` (the 16 bytes at `0x134`) and `title`. When the CGB flag is
  set and `0x13F..0x143` holds four uppercase letters or digits, those bytes
  are `manufacturer_code` and the title stops before them. Otherwise the
  title runs to `0x143` (CGB flag set) or `0x144`. `title` keeps printable
  ASCII before the first NUL and shows other bytes as `?`.
- `cgb_flag` and `cgb`: `compatible` (`0x80`), `required` (`0xC0`), `none`
  (bit 7 clear) or `other`.
- `sgb_flag` and `sgb_supported`. Super Game Boy functions need flag `0x03`
  and old licensee code `0x33`. A flag outside `0x00` and `0x03` is
  undocumented and keeps its raw byte.
- `cartridge_type`, `mapper` (`none`, `mbc1`, `mbc2`, `mmm01`, `mbc3`,
  `mbc4`, `mbc5`, `mbc6`, `mbc7`, `pocket-camera`, `tama5`, `huc3`, `huc1`,
  or null for an undocumented byte) and `features` (`ram`, `battery`,
  `timer`, `rumble`, `sensor`).
- `rom_size_code` and `declared_rom_bytes` (32 KiB shifted by codes
  `0x00..0x08`; codes `0x52`, `0x53` and `0x54` declare 72, 80 and 96 banks
  of 16 KiB; otherwise null).
- `ram_size_code` and `declared_ram_bytes` (2 KiB for code `0x01`; null for
  undocumented codes). MBC2 has built-in RAM that the header does not
  declare.
- `destination_code` and `destination` (`japan`, `overseas` or null).
- `old_licensee_code` and `new_licensee_code` (two characters at `0x144`,
  meaningful when the old code is `0x33`). REA does not map licensee codes to
  publisher names.
- `version`.
- `header_checksum`: declared byte at `0x14D` and the value computed over
  `0x134..0x14C`, with `status` `match` or `mismatch`.
- `global_checksum`: the big-endian word at `0x14E` and the 16-bit sum of
  every other byte in the file, with `status` `match` or `mismatch`. The
  boot ROM does not check this value.

## Members

| Path          | Holds                                |
| ------------- | ------------------------------------ |
| `header.bin`  | The 80-byte header at `0x100..0x150` |
| `program.bin` | The whole file, as stored            |

Each member's `format_metadata` (`kind: "game-boy-rom-entry"`) records
`role` (`header` or `program`). Both are stored ranges and are counted
separately toward `artifact_limits.expanded_bytes`.

## Limitations

Coverage is `complete` only when nothing below applies. Otherwise coverage is
`unknown` and a limitation names the cause:

- The logo's second half differs from the boot logo.
- The declared header or global checksum differs from the computed one.
- The file is shorter than the declared ROM size (the limitation names the
  offset where the file ends) or longer (it names the offset where the
  bytes outside the declared size begin).
- The cartridge type, ROM size code, RAM size code, destination code or
  Super Game Boy flag is outside the documented table. An unknown destination
  keeps the raw byte in `destination_code` and sets `destination` to null. An
  unknown Super Game Boy flag keeps the raw byte in `sgb_flag` and sets
  `sgb_supported` to false.

There is no fixed size ceiling. The header is parsed and the global checksum
is summed in bounded reads, so the file is not held in memory. Inventory
still reads the stored members, including `program.bin`, to hash them.

## CLI

```sh
rea inspect-artifact ./game.gb --detail summary --evidence_output gameboy-evidence.json --json
rea extract-artifact ./game.gbc --json
```

## Opening the program image

REA does not disassemble SM83 code. `raw-binary` does not admit SM83, and
routing a console image through an installed Ghidra language is the open
design in [#5657](https://github.com/morluto/rea/issues/5657). Bank 0 maps at
`0x0000..0x3FFF` and the switchable bank at `0x4000..0x7FFF`; the mapper
decides which file range is visible there.

## Verification scope

Synthetic images cover header facts, every CGB flag form, matching and
mismatched header and global checksums, a top-half and a full logo mismatch,
short and long files against the declared size, undocumented type and size
codes, a truncated header, a 2 MiB image summed in more than one read, and
the expanded-bytes allowance. The fixtures carry a test logo pattern that
tests register, not the boot logo. No commercial ROM was used.
