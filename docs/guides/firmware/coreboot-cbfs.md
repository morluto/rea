# Coreboot CBFS and FMAP ROM images

REA inspects, extracts, and semantically diffs offline Coreboot firmware ROM
images (`__FMAP__` flash maps and `LARCHIVE` / `ORBC` Coreboot Filesystem
volumes) through the existing `inspect_artifact`, `extract_artifact`, and
`compare_artifacts` operations under format `coreboot-cbfs`.

## Supported structures

- **Flash Map (`__FMAP__`):** decodes FMAP major/minor version, base address,
  declared ROM size, image name, and area table entries (`offset`, `size`,
  `flags`: `static`, `compressed`, `ro`, `preserve`) to locate the primary
  `COREBOOT` / `FW_MAIN_A` / `FW_MAIN_B` CBFS region.
- **CBFS Master Header (`ORBC`):** resolves the master header via the x86
  top-of-ROM relative pointer (`EOF - 4`) or a `cbfs master header` (`0x02`)
  file entry, reporting CBFS version (`v1`/`v2`), ROM size, bootblock size,
  alignment, and architecture (`x86`, `arm`, `aarch64`, `mips`, `riscv`,
  `ppc64`).
- **CBFS File Chain (`LARCHIVE`):** walks aligned CBFS file headers without
  buffering the full ROM, classifies Coreboot file types (`bootblock`, `stage`,
  `legacy-stage`, `self`, `fit-payload`, `optionrom`, `raw`, `microcode`,
  `intel-fit`, `fsp`, `mrc`, `efi`, `amdfw`, `cmos-layout`, `spd`, etc.), skips
  `empty` (`0xffffffff`) and `deleted` (`0x00000000`) gaps from exposed entries
  while preserving counts, and decodes extended CBFS attributes:
  - `BCZL` compression (`none`, `lzma`, `lz4`, `zstd`) and declared
    `decompressed_size`.
  - `StgH` stage headers (and 28-byte `CBFS_TYPE_LEGACY_STAGE` `0x10` stage
    subheaders) reporting `compression`, `load_address`, `entry_offset`, and
    `memory_length`.
  - `hsaH` declared hashes (`sha1`, `sha256`, `sha512`).
- **SELF Payload Headers (`0x20`):** parses uncompressed 28-byte
  `cbfs_payload_segment` tables (`CODE`, `DATA`, `BSS `, `ENTR`, up to 64
  segments) to report `payload_entry_point`, `payload_segment_count`, and
  `payload_segments_compressed` (marking unterminated tables with an explicit
  limitation while keeping the full raw payload extractable).

## CLI workflow

```sh
rea inspect-artifact ./coreboot.rom --json
rea extract-artifact ./coreboot.rom --output-root "$PWD/extracted" --json
rea compare-artifacts ./coreboot_v1.rom ./coreboot_v2.rom --json
```

When inspecting a full Intel x86 SPI NOR flash dump containing Coreboot, first
extract `regions/01_bios.bin` with `extract_artifact`, then run
`inspect-artifact` on the extracted BIOS region to enumerate its FMAP and CBFS
components.

## Comparison

`compare_artifacts` compares `coreboot-cbfs-entry` metadata (`cbfs_type`,
`cbfs_type_raw`, `compression`, `decompressed_size`, `load_address`,
`entry_offset`, `memory_length`, `declared_hash_algorithm`,
`declared_hash_hex`, `payload_entry_point`, `payload_segment_count`,
`payload_segments_compressed`) alongside
each member's SHA-256 content digest. Fields whose attribute or subheader could
not be decoded are recorded in `unreadable_fields` so comparison preserves
uncertainty (`unknown`) rather than equating or contrasting unreadable nulls
against genuinely absent attributes.

## Limits and bounds

- Fixed representation ceilings (no runtime override): at most 1,024 FMAP areas
  (`The Coreboot FMAP area allowance`), 16,384 walked `LARCHIVE` records
  (`The Coreboot CBFS record allowance`), and 4 MiB of aggregate retained member
  names, normalized paths, and implied directory prefixes (`The Coreboot CBFS
  path allowance`; keys deeper than 16 path segments or beyond 16,384 implied
  directories flatten directly under `cbfs/` while keeping the raw key in
  `cbfs_name`). Inputs exceeding any ceiling are refused with a structured
  fixed-ceiling failure rather than silently dropping entries.
- Aggregate exposed member bytes count toward `artifact_limits.expanded_bytes`.
- Uncompressed SELF payload segment tables probe up to 64 28-byte segments
  (1,792 bytes); if no `ENTR` terminator is reached within that bound, the
  member stays extractable in full and coverage is marked `unknown` with an
  explicit limitation.

## Limitations

- Read-only and offline: compressed CBFS members (`lzma`, `lz4`, `zstd`) are
  exposed as their stored compressed bytes with `compression` metadata rather
  than decompressed; declared `hsaH` hashes are reported without verification;
  nothing is executed.
