# EROFS filesystem images

`inspect-artifact` and `extract-artifact` read EROFS filesystem images on macOS,
Linux and Windows. Newer Android versions use EROFS for `system.img`,
`vendor.img` and `vendor_dlkm.img`. REA does not mount the image, run anything
from it, or need another tool or administrator rights.

```sh
rea inspect-artifact ./vendor.img
rea extract-artifact ./vendor.img --output-root "$PWD/vendor"
```

REA recognizes the image by the superblock at byte 1024, not by its file name.
`open_binary` reports `format: "erofs"`.

If the image is stored as an Android sparse image, extract it first and then
inspect the `image.raw` file it contains. See
[Android sparse images](android-sparse-image.md).

## What the inventory lists

The root occurrence's `format_metadata` (`kind: "erofs"`) has the UUID, volume
name, block size, block and inode counts, the names of the filesystem features,
the compression algorithms that the superblock declares, and counts of
directories, files, symbolic links and special nodes. Unrecognized bits in the
compression algorithm bitmap appear as `compression-bit-N` in `compression`
and make coverage `unknown`. Files that use supported algorithms remain readable.

Every file, directory and symbolic link that the directory tree reaches is
listed. Its `format_metadata` (`kind: "erofs-entry"`) has the same fields as an
[ext4 entry](ext4-images.md#what-the-inventory-lists). `inode` is the EROFS node
number, and `layout` can also be `compressed`.

A `compressed` file has no `source_location`, because its bytes do not exist in
the image as they are. Files that share compressed or packed data are each listed
with their own content.

## Compression

LZ4 (including LZ4HC), DEFLATE and Zstandard files are decoded. Files compressed
with MicroLZMA are listed without content, and a limitation says so.

Each compressed file is decoded when it is hashed or extracted. If its data is
damaged, that file is reported as unreadable with the reason, and the other files
stay available.

## What is not read

- Extended attributes, including SELinux labels and file capabilities
- Metadata checksums
- Data that the image keeps on a separate device (`mkfs.erofs --blobdev`)

An image that uses 48-bit block addresses, compressed metadata, or a feature REA
does not know is refused as unsupported. A compact index whose clusters are larger
than a block is reported for that file, because no known tool writes one to check
against.

Coverage is `unknown`, with a limitation that says why, when a directory, file or
link target cannot be read, when the image is shorter than its superblock
declares, or when bytes follow the filesystem. Android images often keep
dm-verity hashes and an AVB footer there.

## Limits

Set these per call with `artifact_limits.erofs`. The fields and defaults are the
same as [for ext4 images](ext4-images.md#limits). `mapping_bytes` counts the chunk
and compression indexes, including the index of data that several files share.

The decoded size of each file counts toward `artifact_limits.expanded_bytes`. See
[limits and recovery](../../reference/limits-and-recovery.md).

## Verification

Images made with `mkfs.erofs` 1.5 and 1.8.6 were compared with the directory they
were made from. They cover plain, inline, chunked, compressed, packed and
deduplicated files, legacy and compact indexes, and 512-byte, 1 KiB and 4 KiB
blocks. All entries matched in content, permissions, owner, time and link target.
One set used 648 MB of Linux libraries and scripts. Images with larger blocks
were tested only with synthetic files, and images from a real Android build were
not tested.
