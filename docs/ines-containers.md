# iNES and NES 2.0 container inspection

REA recognizes iNES from the `NES` + `0x1a` byte signature, independently
of the file extension. Header byte 7 bits 2–3 equal to `0b10` select NES 2.0,
and bits 2–3 equal to `0b00` are read as classic iNES; both report the `ines`
artifact format. The remaining values, `0b01` and `0b11`, keep the `ines`
container identity but are refused as an unsupported iNES header variant at
byte 7.
This read-only container inspection uses portable Node.js file reads; it needs
neither Ghidra nor an emulator.

```bash
rea inspect-artifact ./cartridge.nes --json
rea extract-artifact ./cartridge.nes --json
```

Through MCP, call `open_binary` with the local path, then `inspect_artifact`.
Use `extract_artifact` to materialize the regions in the fresh directory named
by its result. The caller owns that successful extraction directory.

## Header and file regions

The four signature bytes identify the container even if the file ends before
the 16-byte header is complete. For files of 4 to 15 bytes with that signature,
`inspect-artifact --json` returns `unsupported_target` with `details.format`
set to `ines`, `failure_kind` set to `truncated` and `field` set to `header`.
The reported offset of 0 marks the start of the header. Obtain a complete
dump before interpreting mapper flags or extracting PRG and CHR regions.

If the file ends inside the signature, recognition also depends on the
selected name, which can come from a symlink. For example, compare
`rea inspect-artifact cut.nes --json` and `rea inspect-artifact cut.data --json`
on copies containing only `N`, `NE` or `NES`. The `.nes` path reports a
truncated iNES header. The `.data` path returns `target_unavailable`
with `details.constraint: "file_format_rejected"`. Once all four
signature bytes are present, both names give the same header diagnostic
for a file that ends there.

With `detail` omitted, a successful CLI inspection can return a summary
when the complete Evidence exceeds the
[agent result budget](reference/limits-and-recovery.md#agent-result-budget).
For example, a classic iNES file with 64 PRG units and no CHR or trainer
has 65 regions including the header. Its inventory can exceed the default
32,768-byte budget. Follow `delivery.next` with `inspect-analysis-view` to
page the saved record, or request all regions inline for reconstruction.

```sh
rea inspect-artifact ./cartridge.nes --detail complete --json
```

The complete result includes `container-header` and `reconstruction`
observations. The inventory under
`normalized_result.substeps[].evidence.normalized_result` contains the
graph and an `ines` object:

- `ines.header`: `format` (`ines` or `nes-2.0`), original 16-byte `header_hex`,
  PRG/CHR file-unit counts, mapper, raw flags 6/7, and trainer and battery
  flags. Classic iNES also reports its existing declared mirroring mode.
- NES 2.0 headers add `prg_rom_bytes`/`chr_rom_bytes`, the 12-bit mapper and
  `submapper`, `console_type`, `cpu_ppu_timing`, declared PRG-RAM,
  PRG-NVRAM, CHR-RAM and CHR-NVRAM byte sizes (`0` when none is declared),
  `misc_rom_count` and `default_expansion_device`. Vs. System headers add
  `vs_ppu_type` and `vs_hardware_type`; extended console headers add
  `extended_console_type`. These codes are reported as numbers. When the
  exponent-multiplier form declares a ROM size, its unit count is omitted
  rather than reported as zero. `nametable_layout_flags` preserves byte 6's
  `arrangement_bit` (bit 0) and `alternative_layout_bit` (bit 3) as header
  flags. Their effective behavior can depend on the mapper.
- `occurrences[]`: each region's path, `source_location.offset` and
  `source_location.length` in the original container. Follow `artifact_id` to
  the node's observed SHA-256 and byte count.
- `ines.reconstruction`: ordered region paths, concatenated byte count,
  SHA-256 and `verified: true`. REA accumulates the concatenation digest during
  the same physical-order region scan that produces node hashes, then compares
  it with the original whole-file digest. Final source freshness is also checked.
  No reconstructed file is written during inspection.

Regions are `header.bin`, optional `trainer.bin` (512 bytes),
`prg/000.bin` onward (16 KiB each), `chr/000.bin` onward (8 KiB each), and
optional `trailing.bin`. An exponent-multiplier size is one `prg.bin` or
`chr.bin` region of the declared byte length. When NES 2.0 declares
miscellaneous ROMs, all bytes after CHR-ROM form `misc-rom.bin` instead of
`trailing.bin`; the boundaries between several miscellaneous ROMs are
mapper-specific and are not split. Every input byte is retained, including
unused header fields and uninterpreted trailing data. Zero CHR-ROM units create
no CHR region; REA does not fabricate CHR-RAM contents. Declared RAM and NVRAM
sizes create no regions.

Reader shutdown stops region streams and waits for admitted reads and final
source checks before releasing an extraction-owned descriptor. Inventory readers
leave their borrowed descriptor open for the admitting scope. A failed descriptor
close retains the same owner for retry.

After extraction, concatenate the materialized files in
`ines.reconstruction.region_order` from the inspection inventory. Their bytes
reproduce the input exactly. Graph path order is lexical and is not physical
file order; use the explicit region order or source offsets.

## Check memory declarations when there is no CHR file

For NES 2.0, a missing CHR region tells you how much CHR-ROM was
stored. To find the declared writable memory, run
`rea inspect-artifact ./cartridge.nes --detail complete --json` and
read both fields in `ines.header`. Byte 11 encodes CHR-RAM in the low
nibble and CHR-NVRAM in the high nibble.

| Byte 11 | `chr_ram_bytes` | `chr_nvram_bytes` |
| ------- | --------------- | ----------------- |
| `0x00`  | 0               | 0                 |
| `0x07`  | 8192            | 0                 |
| `0x70`  | 0               | 8192              |

With one 16 KiB PRG unit, no CHR-ROM, trainer or trailing bytes, all
three files reconstruct from `header.bin` and `prg/000.bin` alone.
Even `verified: true` only confirms the stored bytes. The 8192-byte
declarations add no bytes to the 16,400-byte dump.

## Diagnose a reserved-bit error at byte 13

In NES 2.0, read the low two bits of byte 7 before interpreting byte 13.
For example, these headers can all declare one 16 KiB PRG unit and no
CHR-ROM in a 16,400-byte file.

| Byte 7           | Byte 13 | Result                                                      |
| ---------------- | ------- | ----------------------------------------------------------- |
| `0x09`           | `0x52`  | Vs. System with `vs_ppu_type: 2` and `vs_hardware_type: 5`  |
| `0x0B`           | `0x52`  | Refused because the upper four bits of byte 13 are reserved |
| `0x0B`           | `0x0A`  | Extended console with `extended_console_type: 10`           |
| `0x08` or `0x0A` | `0x0A`  | Refused because all of byte 13 is reserved                  |

If `details.reason` names byte 13, check both bytes against the original
dump. Clearing byte 13 could discard a declared hardware type if the
console selection in byte 7 was copied incorrectly.

## Compare equal PRG sizes encoded two ways

A removed PRG path and an added one can describe the same bytes. Consider
two NES 2.0 files with identical 16 KiB PRG data, no trainer and no CHR
data. Only header bytes 4 and 9 differ.

| Byte 4 | Byte 9 | `prg_rom_units_16k` | Extracted path |
| ------ | ------ | ------------------- | -------------- |
| `0x01` | `0x00` | 1                   | `prg/000.bin`  |
| `0x38` | `0x0F` | omitted             | `prg.bin`      |

The second header uses exponent 14 and multiplier 1. Both report
`prg_rom_bytes: 16384` and a PRG range starting at offset 16.
`compare-artifacts` counts one removed and one added member because the
paths differ. Compare the PRG nodes' SHA-256 values before concluding
that the program changed.

## Supported boundary

This lane supports classic iNES with a complete 16-byte header, nonzero
PRG count, complete declared trainer/PRG/CHR payload, and zero reserved bytes
12–15. Dirty legacy headers are refused because their upper mapper bits are
ambiguous; REA does not silently repair them. NES 2.0 additionally requires
nonzero PRG-ROM, zero unused header bits (byte 12 bits 2–7, byte 13 outside
the Vs. System and extended console fields, byte 14 bits 2–7 and byte 15 bit
7), and at least one byte after CHR-ROM when miscellaneous ROMs are
declared. A NES 2.0 size larger than the file, including an exponent-multiplier
size beyond the safe integer range, is refused with its exact declared total;
REA does not fall back to a classic reading. UNIF signatures, unsupported
header variants and truncated payloads are explicitly refused. An arbitrary
file named `.nes` is not admitted as iNES.

The PRG/CHR units describe file storage, not mapper bank sizes or CPU windows.
The mapper number, flags, RAM/NVRAM sizes, timing, console and expansion-device
values are header declarations, not proof of cartridge hardware or runtime
behavior. Bank switching, 6502/65816 disassembly, emulator
sessions and interpretation of console-specific trailing data remain outside
this lane. Raw-binary Ghidra analysis is a separate workflow. This container
increment addresses the first milestone of [#2072](https://github.com/morluto/rea/issues/2072);
the related [#1641](https://github.com/morluto/rea/issues/1641) tracks 6502/65816
native analysis with explicit load addresses and provider limitations. Extracted
PRG units still need caller-selected CPU windows before static code analysis;
their physical file offsets do not establish those addresses.

Source-owned byte fixtures verify original offsets and hashes, extraction and
byte-exact reconstruction, CLI/stdio MCP parity, malformed/unsupported inputs,
failed target-switch recovery, cancellation and source identity. These checks
do not establish emulator behavior or compatibility with every historical ROM.
The portable CLI/stdio MCP acceptance and source-identity checks run in Linux
and macOS CI. The same workflows have also been executed on native Windows x64.
Synthetic NES 2.0 headers additionally cover simple and exponent-multiplier
sizes, trainer and miscellaneous ROM regions, console and timing fields,
refused declarations, source-boundary extraction and compiled CLI inspection
in the same Linux and macOS CI jobs. No real NES 2.0 cartridge image is
part of the test suite.

Format references: [iNES](https://www.nesdev.org/wiki/INES) and
[NES 2.0](https://www.nesdev.org/wiki/NES_2.0).
