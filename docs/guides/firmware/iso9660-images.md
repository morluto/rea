# ISO 9660 disc images

`inspect-artifact` and `extract-artifact` read ISO 9660 (ECMA-119) disc
images, such as installer, recovery, and appliance `.iso` files, on every
host. The first volume descriptor starts at sector 16 (byte offset 32768).
Its type occupies one byte. REA checks for the `CD001` identifier at byte
offset 32769 regardless of filename. It reads the local bytes without
mounting the image, calling a host tool, or executing anything in it.

If the file ends immediately after `CD001`, REA recognizes ISO 9660 even
without the descriptor version byte. `inspect-artifact --json` reports
`unsupported_target` with `details.failure_kind` set to `truncated` and
`details.field` set to `volume_descriptor`. The reported offset of 32774
marks the end of the file. Retrieve a complete image before inspecting
volume facts.

The same reader serves CLI and MCP. The root is an archive with unknown
executable architecture. `open_binary` reports `format: "iso9660"`, also for
an image named with a Hopper `.hop` suffix; selecting the database target
kind keeps the database interpretation.

## Volume facts

The root occurrence's `format_metadata` (`kind: "iso9660"`) records the
primary volume descriptor: system, volume, volume set, publisher, data
preparer, and application identifiers; volume space size in blocks; the
logical block size; volume set size and sequence number; path table size;
the walked tree's root extent; and the creation, modification, expiration,
and effective dates. Dates that are unrecorded or not valid calendar times
are `null`. These are observed declarations from the image and are
untrusted. It also records the El Torito boot catalog sector as declared (a
boot record whose version is not 1 returns `unsupported_target`). The
descriptor count, whether an El Torito boot record is present, the Joliet
level, which tree supplied names (`name_source`), and the directory and file
counts are derived from the descriptors found and the tree walked.

Both-endian fields are decoded from both halves. A disagreement is a
malformed image, except in the data length of a directory record inside a
directory extent. REA takes that length from its little-endian half, as
Linux, libarchive, and pycdlib do, because mastering programs have written
images whose big-endian copy is wrong. A file or directory entry whose
record disagrees carries a limitation with both values; which one is
correct is unknown.
Disagreements in the opening `.` and `..` records are reported as container
limitations with the directory, record offset, and both stored values. Those
records do not become separate entries. These warnings do not change which
records were examined.
Only 2048-byte logical blocks and file structure version 1
are decoded; other values return `unsupported_target`. A volume set size of
0, a sequence number outside the set, or a volume space that ends before the
descriptor set terminator is malformed. The descriptor's root record must be
a single-extent directory with identifier 0x00 on this volume, whose data
length agrees in both halves.

Every directory record names its volume. A volume sequence number of 0 or
above the declared volume set size names no volume and is malformed. Another
volume within the set returns `unsupported_target`, because REA reads one
image and does not follow references to other volumes.

### Check the offset byte when a date is null

A valid calendar date can still give `null` for the volume's
`creation_date` or a file's `recording_date`. Both fields end with a
signed UTC offset in 15-minute units. REA accepts offsets from -48
through 52 and preserves the local clock time in the result.

For example, take the volume creation digits `2024010203040500` and
the directory record bytes `7c 01 02 03 04 05`. Append the same offset
byte to each field.

| Offset byte | `creation_date`                | `recording_date`            |
| ----------- | ------------------------------ | --------------------------- |
| `fc`        | `2024-01-02T03:04:05.00-01:00` | `2024-01-02T03:04:05-01:00` |
| `34`        | `2024-01-02T03:04:05.00+13:00` | `2024-01-02T03:04:05+13:00` |
| `35`        | `null`                         | `null`                      |

All three inventories can have complete coverage. Check the original
field before interpreting a missing date as an unrecorded timestamp.

## Entries

REA walks one directory tree, and every file and directory in that tree
becomes an occurrence. When an eligible Joliet supplementary descriptor is
present (version 1, registered escape sequences), its tree and UCS-2 names are
used; otherwise the primary tree is. `name_source` records which tree was
walked. The primary, Joliet, and other supplementary hierarchies are separate
and may list different files or extents, so a file present only in a tree that
was not walked is not reported. REA does not establish that two trees list the
same files. The inventory's coverage is therefore `complete` only when the
primary tree is the image's only tree, the image ends exactly at the declared
volume space, and the system area holds only zeros. Bytes after the declared
volume space are not exposed as entries; they are named in a limitation with
their count and starting offset, and coverage is `unknown`. See
[System area](#system-area) for the bytes before the first descriptor. A
declared volume larger than the image also reports `unknown` coverage with a
limitation naming both sizes.
Otherwise coverage is `unknown`, with a
limitation naming each tree that was not walked: the primary tree when Joliet
names are used, a further Joliet descriptor, or a supplementary descriptor
without Joliet escape sequences. A Joliet descriptor that is not eligible is
skipped with a limitation saying why. An eligible Joliet descriptor whose
volume space size, volume set size, or volume sequence number differs from the
primary descriptor's is malformed. Joliet names are UCS-2; a surrogate pair is
read as the UTF-16 character, and an unpaired surrogate is malformed. A primary
identifier with bytes above 0x7F, which ECMA-119 does not assign, is shown as
Latin-1 with a limitation saying the intended characters are unknown.
The `;1` version suffix (a semicolon followed by digits) and an empty extension dot are removed from file names; a semicolon with no digits after it stays in the name.
`source_path` and the entry's `identifier` keep the stored spelling.

Names that are empty, `.`, `..`, or contain `/`, `\`, NUL, or a control
character become `entry-<index>`, with a limitation naming the rename. So
does a root directory whose name Windows reads as a drive, such as `C:`. A
repeated name gains `-<index>`, and another number if that is also taken.

Each entry's `format_metadata` (`kind: "iso9660-entry"`) records, as
observed in its first directory record, its identifier, extent block,
extended attribute length, raw file flags, recording date, file unit size,
and interleave gap. The extent count and layout and the hidden and associated
flags are derived. Every section of a multi-extent file must repeat the first
section's identifier and its file flags apart from the protection and multi-extent bits, so an
associated file and an ordinary file with the same name are not joined. A
file's `source_location` is its byte range in the
image; extracted children are classified by content, so a `setup.exe` inside
the image reports `pe`.

A multi-extent file whose extents are adjacent is read as one range. Separated
extents are streamed in directory record order for hashing and extraction.
For a separated file, `source_location` covers the first extent only.

A shorter `source_location.length` than `declared_size` can therefore
occur with complete coverage. For example, two copies of the same file
can each have a 2,048-byte section followed by a nine-byte section.

| `format_metadata.extent_layout` | `source_location.length` | `declared_size` |
| ------------------------------- | ------------------------ | --------------- |
| `contiguous`                    | 2057                     | 2057            |
| `fragmented`                    | 2048                     | 2057            |

To verify the fragmented member's hash, use the full 2,057-byte file
from `rea extract-artifact disc.iso --json`. Reading 2,057 consecutive
bytes from the first extent's offset would pick up nine bytes from the
gap and miss the second section.

An interleaved file (non-zero file unit size or gap) is listed with
`hash_status: "unavailable"`. Its `source_location` covers only the first
contiguous file unit. Opening a file rechecks the image's identity before
serving or refusing its contents. Use `occurrence_ids` to extract selected
readable files from an image with interleaved files.

## System area

The first 16 sectors (byte offsets 0 through 32767) come before the volume
descriptors. ECMA-119 reserves them for system use and does not specify their
content. Images that also boot from a USB drive keep an MBR, GPT, or Apple
partition map there, sometimes with boot code. Directory entries do not
normally name these bytes.

REA checks these bytes and does not interpret them. If any are nonzero, a
limitation gives their count and first offset, and coverage is `unknown`. The
files in the directory tree are still listed and can be extracted. For
example, an image with an MBR in its first sector and an otherwise zero system
area reports a first offset below 512. Read the first 32,768 bytes of the
image to see what they hold.

## Bounded work

The reader defaults to at most 64 volume descriptors (`descriptor_count`), 64
nested directory levels (`directory_depth`), 262,144 raw directory records
(`record_count`), 64 MiB of directory extents and Rock Ridge continuation
reads (`directory_bytes`: each continuation block read from the image and each
continuation area walked), and 64 MiB of
expanded entry paths (`path_bytes`, the UTF-8 bytes of each entry's `path`,
`source_path` and `rock_ridge_name`, charged before the entry is kept). The record count includes
`.`, `..`, and each section of a multi-extent file. Exceeding one returns a
`limit` failure reporting the `artifact_limits.iso9660.*` parameter so callers
can raise it and retry the same image. A directory extent, the
root's included, is checked against the image and the declared volume before
its bytes are charged, so a directory that cannot exist is malformed or
truncated rather than over the limit. The walk yields to the event loop and
checks for cancellation every 256 records or padded directory sectors, whether
or not they list an entry, so a long multi-extent chain or padding run is
cancellable. Declared file bytes share the
artifact expansion budget, including separately listed ranges that reuse the
same physical bytes. Interleaved files are excluded from that charge. A directory whose extent was already visited is
a malformed cycle. A directory extent is malformed when it lacks its `.` and
`..` records, when `.` does not describe the directory's own extent or `..`
its parent's (extent block, data length, and extended attribute length; the
root's `..` describes the root), or when a later record uses identifier 0x00
or 0x01. In the Joliet tree, a `..` that describes its own directory is also
accepted: libisofs (xorriso) writes every Joliet `..` record that way. A record too short to hold the padding byte after its even-length identifier, or
that declares an interleave gap without a file unit size, is malformed. The
padding byte's value is not checked: some discs store a nonzero byte there,
and Linux, libarchive, pycdlib, and 7-Zip step over it. An
extent that starts or ends, counting
interleave gaps, outside the declared volume is malformed. An extent inside
the declared volume that the image ends before or within is `truncated`.
These refusals do not produce an empty successful inventory. An empty file without an extended attribute record stores no bytes, so its
extent location is not checked; writers such as libarchive record the
unallocated sentinel `0xfffffff0` there, and the entry carries a limitation
saying its `source_location` names no stored bytes.

```sh
rea inspect-artifact ./installer.iso --detail summary \
  --evidence_output installer.evidence.json --json
rea extract-artifact ./installer.iso --json
```

## Rock Ridge names

On a primary tree that advertises SUSP, a complete Rock Ridge `NM` name
appears in `format_metadata.rock_ridge_name`. The ISO identifier and inventory
path retain their original spelling. A name that continues past its directory
record is read from its `CE` continuation areas. When a continuation area's two
byte-order copies disagree, or the area crosses its logical block, lies past the
end of the volume or the file, or repeats for the same record, the name is
omitted and the entry's limitations say why. Names outside UTF-8 are omitted.

## Not decoded

Rock Ridge symlinks, permissions, and directory relocation (`CL`, `PL`, and
`RE` entries), UDF bridge structures, El Torito boot catalogs and
boot images, path tables, and extended attribute records are not decoded.
Data in the [system area](#system-area) is reported but not interpreted.

ECMA-119 limits the primary directory hierarchy to eight levels, including the
root. [ECMA-119, §7.8.2.2](https://ecma-international.org/wp-content/uploads/ECMA-119_6th_edition_december_2025.pdf#page=22)
REA does not enforce that recording limit: root is depth 0 and the reader
admits deeper directories until `artifact_limits.iso9660.directory_depth`
(default 64) is exceeded, so a nine-level primary tree inspects with complete
coverage.

When bsdtar relocates a Rock Ridge directory, it places the directory under
`rr_moved` and leaves an empty file record at its original path. REA's
primary-tree inventory reports the empty file and the directory with its
contents under `RR_MOVED`, the stored ISO 9660 identifier.

## Verification scope

Source and compiled CLI/MCP tests use images built in TypeScript: primary-only
and Joliet trees with nested directories, a PE child, contiguous and separated
multi-extent files, interleaved files, unsafe names, both-endian mismatches,
directory cycles, extents past the end, unsupported block sizes, depth limits,
cancellation, and cleanup. A Joliet image from macOS `hdiutil makehybrid -iso
-joliet` listed the expected nested paths and sizes, its file digests matched
the source files, and an ISO stored inside it was classified as `iso9660`. A
primary-only `hdiutil makehybrid -iso` image of the same files listed the
same tree.
An image created with bsdtar 3.8.9 using `--format iso9660 --options iso9660:!joliet`
listed `INSTALLE.TXT;1` with the alternate name `installer-release-notes.txt`,
matching `bsdtar -tf`. Images from `mkisofs`, `xorriso`, vendor installer media,
and UDF hybrids were not checked.
