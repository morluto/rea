# SquashFS images

`inspect-artifact` and `extract-artifact` recognize a SquashFS 4.0
little-endian image by the `hsqs` superblock at offset 0, independent of the
file name. SquashFS is the read-only root filesystem of most router, camera
and IoT firmware and of AppImage and Snap packages. REA reads the superblock,
the inode, directory, fragment and id tables, and streams regular files from
their data blocks. Nothing is mounted, and no external tool is needed, so the
reader works on every host.

The same domain facts and artifact reader serve CLI and MCP. The root is an
archive with unknown executable architecture. When a container such as a ZIP
includes a SquashFS image, inventory identifies the image by its superblock
and lists it as a single file. Extract the image from the outer container,
then open the extracted image directly to list or extract its contents.

```sh
rea inspect-artifact ./rootfs.sqfs --detail summary \
  --evidence_output rootfs.evidence.json --json
rea extract-artifact ./rootfs.sqfs --json
```

With MCP, `open_binary` then `inspect_artifact` retains the complete
Evidence. Use `inspect_analysis_view` and its `parent_evidence_id` for exact
logical paths and selected fields.

## Supported variants

Only version 4.0 little-endian images are read. Big-endian (`sqsh`), older
versions (1.x to 3.x) and vendor magics (DD-WRT `hsqt`/`tqsh`, Broadcom
`shsq`/`qshs`, the nonstandard-LZMA `sqlz`/`zlqs`) are refused by name rather
than inventoried. A 4.0 superblock whose block size is not a power of two from
4 KiB to 1 MiB, or whose `block_log` disagrees with it, is refused.

Data and metadata blocks compressed with gzip (zlib), Zstandard or LZ4 are
decoded, as are uncompressed blocks. An image that declares xz, LZMA, LZO or
an unknown compressor keeps its superblock facts as root `format_metadata`
with `inventory: "unavailable"`; the inventory names the compressor in a
limitation and its coverage is unknown. It is not a failure.

## Root and entry facts

Root `format_metadata` (kind `squashfs-image`) records the compressor and its
id, `block_size`, the superblock flags with their names and any unknown bits,
the inode, fragment and id counts, `bytes_used`, `mkfs_time`, every table
offset (null when the superblock marks the table absent), `inventory`, and
the counts of files, directories, symlinks and special files found.

Each directory, regular file and symlink is an occurrence at its path in the
image. Entry `format_metadata` (kind `squashfs-entry`) records the inode
number and type, the permission `mode`, the uid and gid from the id table,
`mtime`, `link_count` (above 1 for hard links), for regular files the
number of data blocks, how many of them are sparse, and the fragment tail
length, and `stored_path_hex` when any path component is not strict UTF-8.
Symlinks keep their stored target bytes and are never followed.
Hard-linked names each appear as their own occurrence with the same content.
Block devices, character devices, fifos and sockets are reported as
traversal omissions, so an image that contains them has unknown coverage.

`compare_artifacts` compares a `squashfs-entry` declaration by basic inode
type, mode, uid, gid, link count and `stored_path_hex`. The basic and extended
layouts of one inode type (for example file types 2 and 9) compare as the same
type, since the choice is a storage detail; `inode_type` keeps the stored
value. Block placement is not compared. Comparing `stored_path_hex` ensures
a non-UTF-8 path (such as byte `ff`) never compares equal to a UTF-8 path with
the same Latin-1 display spelling (such as `c3 bf`, both `ÿ`).

## Validation

Directory entry names must not be empty, `.`, `..`, or contain `/` or NUL.
Duplicate names in one directory, directory cycles, a directory reached by
two names, an entry whose inode number or type disagrees with the inode it
points at, ids outside the id table, and fragment indexes outside the
fragment table refuse the image as malformed. Names are decoded as UTF-8 and
fall back to Latin-1 when the bytes are not valid UTF-8. Such an entry keeps
its stored path bytes as hex in `format_metadata.stored_path_hex` and an entry
limitation, and names are told apart by their stored bytes, so `ff` and `c3 bf`
(both `ÿ`) in one directory are two entries at the same display path rather
than a duplicate. Extracting both refuses the colliding destination before
creating output. Select either occurrence by its inventory identity to extract
it separately. When two different names become the same path after Unicode NFC
normalization, or a directory shares its display path with another entry, the
later entry is listed with its index appended and keeps its stored path bytes.

Every metadata block must declare 1 to 8192 stored bytes and decode to 1 to
8192 bytes. A data block may not declare more stored bytes than the
block size, and every block must lie inside `bytes_used`. When a file is
read, each regular block decodes within its exact share of the file; a corrupt
or short block fails that read as malformed. Fragment blocks retain the image
block-size bound because several files can share their decoded bytes.

## Bounded work

Inventory admits at most 1,048,576 inodes, directories nested 256 deep,
32 MiB of decoded inode, directory, fragment and id metadata (each retained
metadata block also costs 64 bytes), 8,388,608
data-block entries across all regular files, 64 MiB of full entry paths
(UTF-8, plus the stored-byte hex of paths that are not UTF-8), and 64 MiB of
symlink targets (each target as read, and four bytes per target byte for the
text and hex spellings of each name that reaches it). The declared size of
every regular-file name, hard links counted once per name and sparse zeros
included, is admitted against `artifact_limits.expanded_bytes` before the
first entry is published. Fragment reservations cover the union of referenced
physical byte ranges, so hard links and overlapping tails do not hide unused
decoded bytes. Directory listings are
read one entry at a time as the walk reaches them. A Zstandard
block may request at most a 128 MiB decoder window. Each refusal reports the
named allowance. File bytes are streamed one block at a time when a member is
opened, not buffered during inventory; a sparse block is produced as zeros.

Extended attributes and the export table are not decoded.

## Verification scope

Source and compiled MCP tests cover images synthesized in the
`mksquashfs` layout with gzip, Zstandard and LZ4 compression: nested
directories, data blocks, sparse blocks, fragment tails, files stored without
fragments, extended file inodes, hard links, symlinks with non-UTF-8 targets,
device nodes and fifos, an xz superblock, big-endian, older and vendor
variants, unsafe and duplicate names, a corrupt data block, an invalid block
size, a truncated image, names that are not UTF-8, a fragment table that
spans two metadata blocks, cancelling or closing a paused file read, regular
files that together declare more than the expanded-bytes budget (a hard link
charged once per name), and
inode count, data-block, path-byte and symlink-target totals above their
allowances.

An optional real-tool lane
(`tests/boundary/providers/squashfsImageRealCommand.test.ts`) builds images
with the `mksquashfs` on `PATH` at test time and skips when it is absent. It
was run against
squashfs-tools 4.7.5 on macOS and Linux. It covers gzip, LZ4 and Zstandard images with
4 KiB, 128 KiB and 1 MiB blocks, the default tail handling plus
`-no-fragments` and `-always-use-fragments`, nested directories, an empty
directory, file and directory symlinks, a hard link, an empty file, a
multi-block file, a file with all-zero blocks stored sparse, and small
fragment files. It checks that the inventory paths, kinds, counts and
symlink targets match the source tree and that every extracted file's bytes
match its source. An xz image built by `mksquashfs` is checked to report its
superblock with the xz limitation. The lane leaves extended attributes off
(`-no-xattrs`) and does not cover LZO or lzma images, device nodes, or
images from real firmware, which were not verified.
