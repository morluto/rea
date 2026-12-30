# Nintendo DS ROMs

`inspect-artifact` and `extract-artifact` read a Nintendo DS cartridge ROM
(`.nds`) offline. The ROM is inventoried as a container. Its root
`format_metadata` (`kind: "nds"`) holds the cartridge header facts, and the
ARM9 and ARM7 binaries, declared banner, overlay files and filesystem files
are members that can be hashed, classified and extracted. Nothing is decrypted,
decompressed or executed.

The format has no magic number. Detection reads the header, so the file name
does not matter. The unit code must be 0, 2 or 3, the ARM9 binary must start
after the header, and one of these must hold:

- The logo CRC stored at `0x15C` is `0xCF56`, the value for the Nintendo logo,
  and either the logo area or the header checksum at `0x15E` agrees with its
  stored CRC.
- The stored logo CRC is another value, and both the logo area and the header
  checksum agree with their stored CRCs.

Both checksums use CRC-16/MODBUS. The second case covers homebrew that
[ndstool](https://github.com/devkitPro/ndstool/blob/master/source/ndscreate.cpp)
packs with a `0x200`-byte header. It writes a small loader over the logo area.
Unless its author set a title, such a ROM starts with an ARM branch there. REA
then reports the title bytes in a limitation and leaves the member coverage
`unknown`, although it lists the members.

## What the root reports

- Identity: title, game code, maker code, unit code (`nds`, `nds-dsi`,
  `dsi`), device capacity and ROM version.
- `arm9` and `arm7`: ROM offset, entry address, RAM load address and size.
- Table locations: FNT, FAT, both overlay tables and the banner offset.
- `total_used_rom_size` and `header_size`.
- `logo_crc` and `header_crc`: the declared and computed values. A mismatch
  is a limitation, never assumed away.
- Counts: FAT entries (`file_count`), directories reached from the root, and
  complete overlay table rows (`arm9_overlay_count` and `arm7_overlay_count`).
  Both overlay counts include rows that cannot produce a member.

## Members

| Path                              | Holds                                                   |
| --------------------------------- | ------------------------------------------------------- |
| `arm9.bin`, `arm7.bin`            | The CPU binaries, with RAM and entry addresses          |
| `banner.bin`                      | The declared icon/title banner, when present            |
| `overlays/<cpu>/overlay_<id>.bin` | The FAT file an overlay entry names, with its table row |
| `data/<path>`                     | Files named by the FNT directory tree                   |
| `fat/<id>.bin`                    | FAT files no name or overlay reached, listed by file ID |

Each member's `format_metadata` (`kind: "nds-entry"`) gives its role, FAT
file ID, and for overlays the overlay ID, RAM address, RAM and BSS sizes,
static initializer range and flags word. An ARM9 binary's trailing
module-parameter footer, if any, is not part of `arm9.bin`.

A non-zero banner offset declares a banner. Its version word sizes it:
`0x840`, `0x940` and `0xA40` bytes for versions 1, 2 and 3, and `0x23C0`
bytes for the DSi banner version `0x103`. The banner is listed as stored
bytes; its icon and titles are not decoded. A zero banner offset declares
no banner.

To find extractable overlays, check the paths under `overlays/` and their
`format_metadata.file_id` values. For example, a single ARM9 overlay row
that names missing FAT file ID 9 still gives `arm9_overlay_count: 1` but
produces no overlay member. Look for the reason in the inventory
limitations. A valid FAT file without an overlay or filesystem name
remains available by ID, such as `fat/00000.bin` for file ID 0.

## Locate an ARM9 entry in the extracted binary

Complete container coverage can coexist with an entry address outside
`arm9.bin`. Run `rea inspect-artifact game.nds --detail complete --json`
and check the root's `arm9` fields before mapping the entry.

For a directly loaded ARM9 image with an aligned ARM entry, subtract
`ram_address` from `entry_address`. The result is an offset in `arm9.bin`.
Check that the entire instruction fits before adding `rom_offset` to
locate it in the cartridge.

For example, take a 256-byte member loaded at `0x02000000` from ROM
offset `0x4000`. An entry of `0x02000080` maps to member offset `0x80`
and ROM offset `0x4080`. An entry of `0x02000800` would be `0x800`
bytes into that member, beyond its end. In the second case, inspect
the loader's memory mapping before assigning a file offset.

## Comparison

`compare-artifacts` / `compare_artifacts` reports a metadata change for a
matching member path when a CPU binary's `ram_address` or `entry_address`
changes, even if its stored bytes are identical. For overlays it compares
`overlay.ram_address`, `overlay.ram_size`, `overlay.bss_size`,
`overlay.static_init_start`, `overlay.static_init_end` and `overlay.flags`.
The role repeats the member path, and the FAT file ID and overlay ID are
layout fields excluded from metadata comparison.

Compare the `sha256` of the `banner.bin` nodes even when both inventories
report `complete` coverage. In a version `0x103` banner, bytes from
`0x0A40` through `0x123F` inclusive fall between the CRC ranges. Changing
one of those bytes changes the member digest without a CRC diagnostic.
To find the digest in `rea inspect-artifact game.nds --detail complete --json`,
match the `banner.bin` occurrence to its inventory node by `artifact_id`.

## Ranges that disagree with the file

Coverage is `complete` only when the stored checksums agree, every table
was read in full, every range fits in the file, and the header declares no
ARM9i or ARM7i binary. For cartridge images,
bytes beyond both the declared capacity and the last declared range also
make coverage `unknown`. The reader names each problem in a limitation.

- A logo or header CRC mismatch is named. A header CRC mismatch means the
  fields that locate every region may be corrupt.
- If `header_size` extends past the end of the image, the limitation gives
  the declared header size and the file size. Members that fit in the
  image remain available.
- A header text field (`title`, `game_code` or `maker_code`) with unprintable
  bytes or non-zero bytes after its first NUL is reported with its raw hex
  bytes; the decoded text replaces unprintable bytes with `?` and drops bytes
  after the first NUL.
- A CPU binary or FAT entry that ends past the file is not listed. A range is
  never clipped.
- An `nds-dsi` or `dsi` header can declare two more CPU binaries, ARM9i at
  `0x1C0` and ARM7i at `0x1D0`. They are not listed. Each one with a non-zero
  size is named with its offset and size, wherever it lies, and leaves
  coverage `unknown`.
- A banner that starts or ends past the file, or whose version is not 1, 2, 3
  or `0x103`, is not listed and leaves coverage `unknown`. Each banner CRC16
  the version declares is checked; a mismatch is named and also leaves
  coverage `unknown`, while the banner bytes remain listed. The reported
  CRC offset is relative to `banner.bin` and locates the stored checksum.
  For example, in a version `0x103` banner, the CRC at `0x0008` covers
  bytes from `0x1240` through `0x23BF` inclusive. Add the root
  `banner_offset` to those offsets to locate the range in the ROM.
  A mismatch alone cannot identify which byte changed.
- A table that starts past the file is not read. A table that runs past the
  file is read up to the file end. An empty table is not read, wherever it is
  declared, and is not a limitation.
- A truncated FNT main table reports the number of missing directory rows
  and leaves coverage unknown. The walk uses only complete rows. A root
  subtable that starts inside the declared main table is also reported.
- An FNT directory reached twice (a loop or shared subdirectory) is walked
  once. If a directory row names a different parent from the one that
  led to it, the reader reports both IDs and keeps the path it followed.
  Directory rows that share a subtable start cannot establish name
  ownership, so their names are omitted. Each usable subtable ends at the
  next declared start or the end of the FNT. An entry crossing that bound,
  or a subtable reaching it without a terminator, leaves coverage unknown.
  Other directories can still be read, and FAT entries without usable names
  remain available by file ID.
- A name that is not a portable path segment (`/`, `\`, `..`, non-ASCII
  bytes, or a Windows-reserved character, trailing dot/space or device name)
  is reported. Its file is listed under `fat/` if the FAT entry is valid
  and unclaimed.
- If two files in one directory share a name, the first keeps the path.
  For example, if file IDs 1 and 2 both have the name `a.bin` in the `data`
  directory, look for `data/data/a.bin` and `fat/00002.bin`. The same two paths
  can appear when ID 2 simply has no name. Check `limitations` for the
  duplicate name and `coverage.status` for `unknown` to tell them apart.
- An FNT name for a file ID an overlay or another directory already claimed
  is reported, and the earlier listing is kept.
- An overlay that names a file ID another entry already claimed is reported,
  and the earlier listing is kept.
- An overlay that names a file with no valid FAT entry is not listed.
- The declared cartridge capacity starts at 128 KiB and doubles for each
  increment of `device_capacity`. A tail limitation reports the byte count
  and first offset. Padding up to capacity can still receive `complete`
  coverage. REA checks `nds` and `nds-dsi` headers, and `dsi` headers whose
  game code starts with `D`.

Repeated limitations of one kind, such as bad FAT entries or unsafe names,
are itemized up to eight times; one more line counts the rest.

The file and directory ID ranges (61,440 files, 4,096 directories) bound the
FAT, FNT and overlay table sizes REA reads. Expanded FNT paths are further
bounded to 64 directory levels and 16 MiB of aggregate member path text
before paths are allocated or retained. Aggregate readable member bytes
(including distinct FAT entries that alias the same ROM range) are admitted
against `artifact_limits.expanded_bytes` before member bytes are hashed or
extracted.

A file shorter than the `0x160`-byte detection prefix, or one with an unknown
unit code, is not detected as `nds`, so `inspect-artifact` reports an unsupported
binary format. A detected file shorter than the full `0x200`-byte cartridge
header is reported as truncated, and the reader also refuses the shorter
inputs as truncated or malformed when it is handed one directly.

## CLI

```sh
rea inspect-artifact game.nds --detail summary --evidence_output nds-evidence.json --json
rea extract-artifact game.nds --json
```

## Verification scope

A synthetic ROM built from the GBATEK header and NitroROM filesystem
descriptions covers header facts, both CRC results, banners of every
version plus out-of-range, truncated, unknown-version and CRC-mismatching
banners, one overlay, a two-level file tree, an empty overlay table, a FAT
entry past the file end, a directory
loop, an unsafe name, a file ID claimed twice, two overlays that share a
file ID, truncated headers, and ARM9i and ARM7i ranges inside and past the
file. Another synthetic header covers a logo area with other bytes and matching
checksums. Four public homebrew ROMs packed by ndstool were also read. No
commercial ROM was used.
Secure-area encryption, compressed overlays, NitroARC (`NARC`) archives
inside files and the rest of the DSi extended header are not decoded.
