# UBI images

`inspect-artifact` and `extract-artifact` recognize a UBI image (a `.ubi`
file from `ubinize` or a NAND dump of a UBI partition) by the `UBI#`
erase-counter header at offset 0 with a valid header CRC, independent of the
file name. They read the erase-counter (EC) and volume-identifier (VID)
headers and the volume table, then reassemble each volume from its logical
eraseblocks (LEBs). Extraction writes reassembled volumes to the output
directory. Neither operation mounts or attaches the image, modifies the
source, or decodes UBIFS or SquashFS contents inside a volume.

The same domain facts and artifact reader serve CLI and MCP. The root is an
archive with unknown executable architecture. A `UBI#` header whose CRC does
not match, or whose version is not 1, is refused rather than read as a
container.

```sh
rea inspect-artifact ./nand.ubi --detail summary \
  --evidence_output nand.evidence.json --json
rea extract-artifact ./nand.ubi --json
```

With MCP, `open_binary` then `inspect_artifact` with `detail: "summary"`
retains the complete Evidence. Use `inspect_analysis_view` and its
`parent_evidence_id` for exact logical paths and selected fields.

## Eraseblock layout

The physical eraseblock (PEB) size is the distance from offset 0 to the next
EC header with the same `vid_hdr_offset`, `data_offset` and a compatible
`image_seq`, searched on a 512-byte grid up to
`artifact_limits.ubi_image.eraseblock_bytes` (default 16 MiB, range 1 byte to
64 MiB). As in Linux UBI, an
`image_seq` of 0 is unspecified; every nonzero `image_seq` must agree. The
file size must be a whole number of PEBs, and every later EC header must
declare the same layout. Either inconsistency refuses the image. A valid EC
header off the PEB grid within the next four PEBs means eraseblocks before
the second header were skipped, so the size is ambiguous and the image is
refused. The image is also refused when any smaller size on the 512-byte grid dividing
the measured PEB size (still above `data_offset`) fits: a volume table copy
stays valid under it, no declared static volume LEB has a CRC-verified payload
spanning past it, and every off-grid header position on that smaller grid is
erased or holds a damaged UBI header, so the bytes equally describe smaller
PEBs. A valid EC header anywhere in the image where a PEB of any such smaller
size would begin shows that PEBs were skipped and also refuses it. Both header
checks set aside a position that only smaller sizes would begin at under which
no volume table copy stays valid or a CRC-verified static LEB crosses the
smaller boundary: no smaller PEB starts there, so the header is LEB data, such
as a nested UBI image inside a static volume. The LEB size is the PEB size
minus `data_offset`.

Root `format_metadata` (kind `ubi-image`) records `peb_size`, `leb_size`,
`vid_header_offset`, `data_offset`, `image_seq`, the PEB count and how many
PEBs are mapped to a LEB, free (an EC header with an erased VID area), erased
(all `0xFF`) or corrupt, the minimum and maximum erase counters, and the
number of stale LEB copies. A PEB whose EC or VID header has a bad magic,
version or CRC, or whose VID header declares sizes that do not fit a LEB, is
counted in `corrupt_peb_count`, skipped and named in the limitations. When
any PEB is corrupt, inventory and extraction coverage are unknown. Complete
volumes remain available. When
only the VID header is corrupt, the valid EC header still counts toward the
erase counter range and the `image_seq` agreement check.

A free PEB should be erased from its VID header to its end. When one holds
other bytes after the erased VID header, REA still counts it as free, as Linux
UBI does. The limitations then name how many free PEBs hold such bytes and the
offset of the first of these PEBs, and inventory and extraction coverage are
unknown. In a raw NAND dump read without error correction, a few flipped bits
can cause this.

After a static payload, REA accepts zero padding followed by erased bytes
(`0xFF`). Either part can be empty. The reserved alignment padding
(`data_pad`) at the end of a static or dynamic block must be erased.
Unexpected bytes make inventory and extraction coverage unknown. The
limitation reports the number of affected blocks and the first unexpected
byte offset in the image. Extraction still stops at the declared payload
or the end of the usable logical block.

Static payload CRC checks for competing copies and candidate geometry share
the `UBI static payload CRC bytes` budget of twice the image size. Each
distinct payload range counts once across all candidates. The parser refuses
the image if another check would exceed the budget.

## Volume table

The layout volume (`vol_id` 0x7FFFEFFF) stores two copies of the volume
table in LEB 0 and LEB 1. Each record's CRC is checked, the update marker must be 0 or 1, and empty
records must be all zero. A record's `data_pad` must equal `leb_size % alignment`, as
Linux `vtbl.c` checks. Nonzero bytes in a record's reserved padding (offsets
145..167) are retained but not interpreted, and make inventory coverage
unknown with the first record, count and record offset named. The first valid
copy is used; `volume_table_source_leb` names
it. When both copies are valid but differ, or only one copy is valid, the
inventory names that limitation. With no valid copy the image is refused.

Each volume is an occurrence at `volumes/<name>`. Names keep letters, digits,
`.`, `_` and `-`; other runs become `_`, leading dots are dropped, an empty
name becomes `volume-<id>`, and a name that collides with an already used
occurrence name gets a `-<n>` suffix. Volume
`format_metadata` (kind `ubi-volume`) records the volume id, name, `dynamic`
or `static` type, `reserved_pebs`, `alignment`, `data_pad`, the update marker,
flags (with `autoresize`), the usable LEB size, `used_ebs` for static volumes,
mapped, stale and missing LEB counts, and the reassembled `data_bytes`.
Names are decoded as UTF-8; when that replaces invalid bytes,
`name_bytes_hex` keeps the stored bytes, and it is null otherwise.

### Repeated stored names are refused

A volume table copy whose records repeat the same stored name is a layout
error. The reason names both record ids, for example
`records 0 and 1 have the same name`. When the other copy is valid, inventory
uses it and reports that only one valid volume table copy was found. When
neither copy is valid, inspection fails as `malformed` and reports each
copy's reason, such as `no valid volume table (copy 0: ...; copy 1: ...)`.

The `-<n>` suffix instead separates distinct stored names whose sanitized
occurrence names collide. For example, the table may contain both `a/b` and
`a_b`: they are written as `volumes/a_b` and `volumes/a_b-1`, while each
volume's stored `name` keeps its original spelling.

The summary view keeps the root scalars under kind `ubi-image-summary` and
replaces the `volumes` array with `volume_count` and
`extractable_volume_count`. The complete Evidence keeps the array.

## Reassembly

For each `(vol_id, lnum)` the copy with the highest `sqnum` wins; older
copies are counted as stale. Two copies with the same `sqnum` refuse the
image, as in Linux UBI, since neither is newer. A newer wear-leveling
copy (`copy_flag` set) wins only when its data matches its VID `data_crc`.
If it fails that check and the older block is also a wear-leveling copy,
the older copy must pass its own check before REA can use it.

A static volume holds LEBs `0` to
`used_ebs - 1`, each contributing its VID `data_size` bytes, so the last LEB
stops at its stored size. A dynamic volume holds full usable LEBs
(`leb_size - data_pad`) from LEB 0 to its highest mapped LEB; trailing
unmapped LEBs are not part of the output.

### Check which wear-leveling copy survived

A mapped LEB can still be unreadable. For example, take a dynamic volume
with just LEB 0, stored in two wear-leveling copies at PEB 2 and PEB 3.
PEB 3 has the higher `sqnum`. In each case below, `mapped_leb_count` is 1
and `missing_leb_count` is 0.

| Copies passing the data CRC check | `source_ranges` | `hash_status` |
| --------------------------------- | --------------- | ------------- |
| Both                              | PEB 3           | `verified`    |
| Only PEB 2                        | PEB 2           | `verified`    |
| Neither                           | Empty           | `unavailable` |

When neither copy passes, the volume stays listed with `extractable: false`
and `data_bytes: null`. Check those fields before treating a volume with
no missing blocks as ready to extract.

### Trace extracted bytes to physical eraseblocks

A reassembled volume can have `source_location: null`. Check the
volume's `format_metadata.source_ranges` for the physical offsets that
contributed bytes. Follow logical block order (`lnum`) even when the
offsets decrease.

For example, a dynamic volume with two mapped LEBs of 1,920 usable bytes
each can have these ranges after a stale copy of LEB 0 is discarded.

| `lnum` | `peb` | Image `offset` | Offset in extracted volume |
| ------ | ----- | -------------- | -------------------------- |
| 0      | 7     | 14464          | 0                          |
| 1      | 5     | 10368          | 1920                       |

Byte 1,925 in the extracted volume comes from image offset 10,373.
Sorting by physical offset would reverse the two blocks.

### Missing or inconsistent blocks

A missing LEB inside that range refuses the volume with a named limitation
and `hash_status: unavailable`; REA does not fill the gap with `0xFF` or
zero bytes. A static volume whose LEBs disagree on `used_ebs`, declare a
`used_ebs` of 0 while mapped, declare more
data than a LEB holds, or hold less than a full usable LEB before the last
one, is refused the same way, as is a volume whose VID headers declare a
volume type or `data_pad` other than its volume table record. A volume with no mapped LEB is empty only when no PEB is corrupt, and a
dynamic volume with fewer mapped LEBs than `reserved_pebs` can establish its
end only when no PEB is corrupt; otherwise a corrupt PEB may have held its
data, so it is refused the same way (with `used_ebs: null` for unmapped static
volumes). LEBs of volumes without
a volume table record, and LEB numbers outside their volume, are counted in
`ignored_leb_count`. A full extract fails when any volume is refused.

For example, if `volumes/rootfs` is missing LEB 1 between LEBs 0 and 2,
a full extraction reports `details.reason: "unavailable"`. To recover an
intact `volumes/config`, run `rea inspect-artifact ./nand.ubi --detail complete --json`.
In the `inventory_artifact` substep, find the occurrence with that logical
path and `hash_status: "verified"`. Substitute its `occurrence_id` below
and choose a fresh output directory.

```sh
rea extract-artifact ./nand.ubi --occurrence-id occ_EXAMPLE --output-root /absolute/config-only --json
```

Other VID `data_crc` values are not verified (`data_crc_verified: false`).

## Bounded work

Inventory reads 64 bytes at offset 0, the PEB-size search window, and the
first `vid_hdr_offset + 64` bytes of each PEB, the four PEBs after the
first to check the PEB size (twice when its first off-grid header turns
out to be LEB data), the whole image once in 64 KiB chunks for EC
headers where a smaller PEB would begin (when a smaller size is possible), the
first `vid_hdr_offset + 64` bytes at each smaller-grid header position until
one is written, the data of wear-leveling copies that compete
with another copy, then the two volume table copies. It admits at most
`artifact_limits.ubi_image.eraseblock_count` PEBs (default 262,144, range 1 to
1,048,576) and 128 volumes. Exceeding either `artifact_limits.ubi_image`
allowance refuses the image with `details.reader_limit` naming that parameter;
within its maximum (`can_increase: true`), raise it on the next call to retry
without restarting REA. Volume bytes are
streamed from their LEB ranges when a member is opened, not buffered during
inventory.

The smaller-grid probe cache retains at most 65,536 results. Further positions
are checked without retaining their results, so this cache capacity does not
change which images are accepted.

Inventory also reads the rest of each free or erased PEB in 64 KiB chunks, up to
the first byte that is not `0xFF`.

## Verification scope

Source and compiled CLI/MCP tests cover synthesized images with a static and
a dynamic volume, a stale duplicate LEB, free and erased PEBs, bad EC and VID
header CRCs, an inconsistent PEB size and header layout, disagreeing and
corrupt volume table copies, a missing dynamic LEB, inconsistent static
`used_ebs`, a short non-final static LEB, VID type and `data_pad`
mismatches, PEB sizes measured across a skipped PEB or fitting a smaller
PEB size, zero `image_seq` values, LEBs sharing a `sqnum`, volume table
`data_pad` that disagrees with `alignment`, a mapped static LEB with zero
`used_ebs`, interrupted
wear-leveling copies, sparse LEB numbers near 2^32, non-UTF-8 volume names,
unsafe and duplicate volume names, and nested ZIP member
classification. Parser and byte-reassembly checks also cover four images from
`ubinize 2.1.5`: dynamic and static volumes, non-default volume alignment, and
NAND subpage geometry. Those producer checks did not exercise public CLI/MCP.
Real NAND dumps with OOB data, bad blocks or bit flips were not verified.
Fastmap is not read.
