# Nintendo Switch NSO and NRO executables

`inspect-artifact` and `extract-artifact` read Nintendo Switch NSO modules
and NRO homebrew executables without running, patching or disassembling
them. The reader reports the header facts that pair a module with crash logs
and patches, splits the file into its text, rodata and data segments, and
for NRO lists the icon, NACP and RomFS ranges in the `ASET` trailer.

Detection uses the bytes, not the file name. A file is `nso` when it starts
with `NSO0`, and `nro` when `NRO0` sits at offset `0x10`. A file that ends
just before the last magic byte is detected too.

## What inventory reports

The root occurrence's `format_metadata` (`kind: "switch-executable"`)
records:

- `format`: `nso` or `nro`.
- `version` and `flags`. For NSO, bits 0–2 mark compressed segments and
  bits 3–5 select hash checks. Bit 7 selects ZBIC for every compressed
  segment. REA reports bit 6 and any higher bits beyond bit 7 in
  `unknown_flags` and adds a limitation when any of them are set.
  For NRO, bits 0 and 1 indicate an aligned header and compression,
  respectively. REA reports any higher bits in `unknown_flags` and marks
  coverage `unknown` while keeping the readable segments and assets.
- `module_id`: the 32-byte build id, as lowercase hex.
- `bss_size`, and the `embedded`, `dynstr` and `dynsym` offset and size pairs
  as the header declares them.
- `mod0_offset`: the MOD0 header offset. For NSO it is read from the loaded
  text at `text+4` and is relative to the start of text, or `null` when the
  text segment is unavailable or its loaded prefix is shorter than eight
  bytes; `mod0_present` is `null`. For NRO it is the header field at file
  offset `0x4`, relative to the start of the file. `mod0_present` reports
  whether `MOD0` appears at that file offset, and is `null` when the four
  magic bytes extend past the end of the file.
- `image_size` (NRO only) and `asset_section`: the `ASET` offset and version,
  or `null` when the NRO has no asset trailer.

Each entry's `format_metadata` (`kind: "switch-executable-entry"`) records
its `role` (`text`, `rodata`, `data`, `icon`, `nacp`, `romfs`), file offset,
memory offset for segments, stored size and whether it is compressed. Entries
are named `text.bin`, `rodata.bin`, `data.bin`, `assets/icon.jpg`,
`assets/control.nacp` and `assets/romfs.bin`.
NSO entries also record `compression` as `none`, `lz4` or `zbic`, including
segments whose content is truncated or unsupported.

## Locate NRO assets in the original file

Offsets stored in the `ASET` header are relative to the start of the
asset section. The inventory has already added `asset_section.offset`
to each of them. Use the member's `format_metadata.file_offset` directly
when checking extracted bytes against the original NRO.

For example, take a synthetic file with `ASET` at offset 178 and two
short test payloads immediately after its 56-byte header.

| Member                | Offset stored in `ASET` | `source_location.offset` | Length |
| --------------------- | ----------------------- | ------------------------ | ------ |
| `assets/icon.jpg`     | 56                      | 234                      | 4      |
| `assets/control.nacp` | 60                      | 238                      | 8      |

The eight bytes at file offset 238 are the entire extracted NACP member.
The member name identifies the declared role. Even complete inventory
coverage leaves the validity of the NACP contents unconfirmed.

## Compressed segments and hashes

NSO segments flagged as compressed are raw LZ4 blocks when flag bit 7 (`0x80`)
is clear. The reader decodes them in memory so it can hash and extract the
loaded bytes. Each complete LZ4 segment counts once toward
`artifact_limits.expanded_bytes` for both its stored and decoded bytes. The reader checks the remaining allowance
before allocating either buffer. A segment that does not fit is still listed
with its declared sizes and `hash_status` set to `unavailable`. Coverage becomes
`unknown`. Smaller segments that fit remain readable.

The limitation gives the total needed for all LZ4 segments whose
stored bytes are present. The same total appears in `reader_limit.required_value`
on the cause of an open refusal. Truncated segments and uncompressed segments
contribute nothing to that total. Raising the budget cannot repair bad data.

Pass that total as `artifact_limits.expanded_bytes` on the next
`inspect_artifact` or `extract_artifact` call. This is a per-call parameter,
so `update_analysis_settings` does not accept it. For a total of 213 bytes,
run `rea inspect-artifact main.nso --artifact-limits '{"expanded_bytes":213}' --json`.

With NSO flag bit 7 (`0x80`) set, compressed segments use ZBIC. REA cannot
decode them. Raising `artifact_limits.expanded_bytes` will not help. They cost
nothing against that allowance. The inventory keeps their declared offsets
and sizes, sets `hash_status` to `unavailable` and `observed_sha256` to `null`,
and explains why. Opening a complete ZBIC segment returns `unsupported`.
A segment with missing stored bytes still returns `truncated`. If the text
segment uses ZBIC, `mod0_offset` is `null`. REA can still read, hash and
extract uncompressed segments in the same file.

For NSO, `declared_sha256` is the header's SHA-256 of the loaded segment and
`observed_sha256` is the digest REA computed. `format_metadata.hash_status` is:

- `match` or `mismatch` when the header's flag asks for a check;
- `not-checked` when it does not (both digests are still reported);
- `unavailable` when the segment was truncated, uses unsupported ZBIC
  compression, is over budget or is not valid LZ4.

A mismatch is a limitation on that entry and on the inventory. It does not
drop the segment.

Bytes after the fixed NSO header and the last non-empty stored segment leave
coverage `unknown`, including NUL bytes. The limitation gives their count and
starting file offset; segments remain available. [`elf2nso`](https://github.com/switchbrew/switch-tools/blob/16fcc678e27208ec631c9a95e85466a243cc47ae/src/elf2nso.c) writes its header
and three compressed segments without final padding. Qualifying unexplained
bytes is REA's coverage policy, not a rule enforced by that producer. `elf2nso`
also writes the segments back to back after the header, so bytes between the
header, the module name and the stored segments leave coverage `unknown` too;
the limitation gives their count, the number of ranges and the first file
offset.

Nonzero bytes in a reserved header field also leave coverage `unknown`, and the
limitation names the field's offset and size. The reserved ranges are `0x08`
(4 bytes) and `0x6c` (28 bytes) for NSO, and `0x64` (4 bytes) for NRO. The first
word of an NRO and the 8 bytes at `0x08` are not checked, because homebrew
stores its entry branch and the text `HOMEBREW` there.

From system version 23.0.0, an NRO can record an additional header at the
offset stored in `0x3c`. REA does not read that header or decompress segments
that it describes, so coverage is `unknown` and the limitation gives the offset.

## Truncated and malformed files

A missing magic refuses the file as malformed. A file with the magic, or one
that ends just before the last magic byte, that ends before the `0x100`-byte
NSO header or the `0x80`-byte NRO header is refused as truncated, and the refusal names the available and required byte counts. An
NSO segment that overlaps the header, an NRO that declares an image size
smaller than its header, and an NRO segment that ends past the declared image
size are refused as malformed.

NRO text can start at offset zero and include the entire `0x80`-byte header.
In that layout, `text.bin` includes the header bytes. REA refuses other
nonempty NRO segments that start inside the header.

A segment or asset whose stored range ends past the end of the file is listed
with a `truncated` limitation, and opening it is refused while the rest of the
inventory is kept. An NRO file shorter than its declared image size adds a
limitation. `elf2nro` places each page-rounded segment at its address and ends
the image at the last segment, so bytes inside the declared image that the
header and no segment cover leave coverage `unknown`, with the same count,
range and offset details. Bytes after an NRO image that do not start with `ASET`, and an
`ASET` header cut short, are reported as uninterpreted; the segments are still
listed. Bytes beyond the end of a valid ASET header and its declared asset
ranges also leave coverage `unknown`. The inventory reports that suffix's file
offset and length while retaining the declared assets. [`elf2nro`](https://github.com/switchbrew/switch-tools/blob/16fcc678e27208ec631c9a95e85466a243cc47ae/src/elf2nro.c)
writes the icon, NACP and RomFS back to back after the ASET header, so an
ordinary NRO has no bytes between the header and the first asset or between two
assets. Such bytes leave coverage `unknown`, and the limitation gives their
count, the number of ranges and the first file offset. Only bytes inside the
file are counted when a declared asset starts past its end. A non-empty asset
whose start falls inside the ASET header is omitted and named in a
limitation. Other assets and executable segments remain available.

For a compressed NSO segment, `source_location.length` gives the stored
length from the header, even if the file ends inside the segment.
`declared_size` gives the loaded size. For example, if `data.bin` starts at
offset 312 and needs 14 stored bytes to produce 13 loaded bytes, a 323-byte
file supplies only 11 of the 14 bytes. A 311-byte file supplies none.
In both cases `hash_status` is `unavailable`. Recover the missing file bytes
before retrying. Raising `artifact_limits.expanded_bytes` cannot repair a
truncated segment.

## Extract an intact segment from a short NRO

Run `rea inspect-artifact main.nro --detail complete --json` and check the
occurrences in the `inventory_artifact` step. A truncated `assets/icon.jpg`
can have `hash_status: "unavailable"` while `text.bin` has
`hash_status: "verified"`. The latter means REA hashed the available text.
Its `format_metadata.hash_status` remains `not-checked` because the NRO
supplies no segment digest to compare.

To extract just the text, replace `occ_EXAMPLE` with the `occurrence_id` of
`text.bin` and choose a fresh output directory. Selecting the truncated
icon fails with `details.reason: "unavailable"`. Obtain the complete file
if you need that asset.

```sh
rea extract-artifact main.nro --occurrence-id occ_EXAMPLE --output-root /absolute/nro-text --json
```

## CLI

```sh
rea inspect-artifact main.nso --json
rea extract-artifact main.nso --json
```

The extracted `text.bin` holds the decompressed code that a disassembler can
load at the reported memory offset.

## Verification scope

Synthetic fixtures built in the tests cover NSO files with compressed and
stored segments, a hash mismatch, unchecked hashes, unknown flag bits, ZBIC
compression flags, a truncated segment, invalid LZ4 data and the expansion
allowance, and NRO files with and without an `ASET` trailer, a truncated
asset and trailing bytes. No retail or homebrew files were checked.
