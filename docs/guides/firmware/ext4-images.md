# ext4 filesystem images

`inspect-artifact` and `extract-artifact` read ext2, ext3 and ext4 filesystem
images on macOS, Linux and Windows. Android `system.img`, `vendor.img` and
`vendor_dlkm.img` files are common examples. REA does not mount the image, run
anything from it, or need another tool or administrator rights.

```sh
rea inspect-artifact ./vendor.img
rea extract-artifact ./vendor.img --output-root "$PWD/vendor"
```

REA recognizes the image by the superblock at byte 1024, not by its file name.
`open_binary` reports `format: "ext4"` for all three filesystem versions.

If the image is stored as an Android sparse image, extract it first and then
inspect the `image.raw` file it contains. See
[Android sparse images](android-sparse-image.md).

## What the inventory lists

The root occurrence's `format_metadata` (`kind: "ext4"`) has the UUID, volume
name, last mount point, block size, block and inode counts, the names of the
filesystem features, and counts of directories, files, symbolic links and
special nodes.

Every file, directory and symbolic link that the directory tree reaches is
listed. Its `format_metadata` (`kind: "ext4-entry"`) has:

- `inode`, `links`, `uid`, `gid` and `mtime` (Unix seconds)
- `mode`: the permission bits as a decimal number, including set-user-ID,
  set-group-ID and sticky. For example, `0755` is `493`
- `layout`, for files: `contiguous`, `fragmented`, `sparse`, `empty`, or
  `unknown` when the content cannot be read
- `name_hex`, only when the stored name is not UTF-8. The entry is then listed
  as `entry-<number>`

A file with several hard links is listed once at each path, with the same
`inode`. Symbolic links have a `link_target` and are not followed. Extraction
writes only regular files. FIFOs, sockets and device nodes are reported as
omissions.

A hole, or space that was reserved but never written, reads as zeros.
For a `fragmented` or `sparse` file with stored data, `source_location` covers
only the first stored run.

`compare_artifacts` reports changes to `mode`, `uid` and `gid`.

## What is not read

- Extended attributes, including SELinux labels and file capabilities
- Deleted files and the journal
- Metadata checksums
- Files, directories and link targets stored inside the inode (the
  `inline_data` feature)
- Encrypted content

Coverage is `unknown`, with a limitation that says why, when:

- a directory, file or link target cannot be read
- the image is shorter than the superblock declares
- bytes follow the filesystem. Android images often keep dm-verity hashes and
  an AVB footer there
- the journal has changes that were not applied, or the superblock records
  errors

The rest of the tree stays listed. An image that uses compression, an external
journal device, or a feature REA does not know is refused as unsupported.

## Limits

Set these per call with `artifact_limits.ext4`:

| Field             | Default | Bounds                                        |
| ----------------- | ------- | --------------------------------------------- |
| `entry_count`     | 262,144 | Directory records followed                    |
| `directory_bytes` | 64 MiB  | Total size of the directories read            |
| `path_bytes`      | 64 MiB  | Total size of listed paths and link targets   |
| `mapping_bytes`   | 64 MiB  | Blocks read to find where file data is stored |

File sizes also count toward `artifact_limits.expanded_bytes`. A file with
several hard links counts at each path. See
[limits and recovery](../../reference/limits-and-recovery.md).

## Verification

Images made with `mke2fs` 1.47.0 were compared with the directory they were made
from: ext2, ext3 and ext4 with 1 KiB, 4 KiB and 64 KiB blocks, `bigalloc`,
`meta_bg`, indexed directories and multi-level extent trees. All 2,520 entries
matched in content, permissions, owner, time and link target. Images from a real
Android build were not tested.
