# cpio archives and Linux initramfs images

Use `rea inspect-artifact initramfs.cpio --json` or MCP `inspect_artifact` to
inventory a local SVR4 cpio archive in the "new ASCII" (`newc`, magic
`070701`) or checksum (`crc`, magic `070702`) format. This is the format of
Linux initramfs images and of `cpio -H newc` output. Recognition uses the
header magic and its hexadecimal fields; the portable ASCII (`odc`, magic
`070707`) and binary cpio formats are not recognized as standalone archives.
macOS flat packages keep their own route for the `odc` payloads inside them.

```sh
rea inspect-artifact initramfs.cpio --json
rea extract-artifact initramfs.cpio --output-root /absolute/output --json
```

The inventory lists regular files, directories and symbolic links. Regular
files keep their stored byte range, so `source_location` is the member's range
in the file and extraction streams those bytes. A symbolic link records its
stored target bytes, with UTF-8 text when the target decodes strictly. Device
nodes, FIFOs and sockets, such as `dev/console`, are reported as omissions and
are not listed as occurrences.

Logical paths drop a leading `/` and empty or `.` folder segments, such as a
leading `./` or the `usr/./` in `usr/./lib`, as the kernel's initramfs unpacker
and `cpio -i` place `/init`, `./init` and `init` at the same location. Each occurrence's
`source_path` keeps the stored name, and a reader-level limitation counts the
renamed members. The archive root (`.`) directory is not listed. A name that
is not strict UTF-8 or that is not a safe relative path, such as
`../etc/passwd`, is counted and left out, and coverage is `unknown`. A
non-directory record named as the root (`.` or `/`) is counted the same way. A
directory record that declares file bytes keeps coverage `unknown`, and a
limitation counts those records because their bytes are not read.

A name is the bytes before the first NUL in its name field, as the kernel reads
it. Writers can pad the field with extra NUL bytes so that file data is
aligned; the padding is accepted, and the data offset still follows the whole
field. A name field with other bytes after its first NUL is counted with the
names that are not safe paths. The zero bytes that align file data and the
next header to four bytes are checked too. When one of them is not zero, the
members are still listed, a limitation gives the offset of the first such
byte, and coverage is `unknown`.

## Hard links

A `newc` writer stores a hard link once per name, with the shared bytes on
one record and zero bytes on the others; GNU cpio and the kernel's
`gen_init_cpio` store them on the last name. Within one archive, REA groups
regular-file records with a link count above one by device and inode number.
Each name that stores no bytes then serves the group's one stored range, and
its `format_metadata.link_data_offset` names that range's offset. The stored
bytes count for the group even when their own name is left out as unsafe. A
group whose archive ends with its trailer and that stores no bytes lists empty
files. A group that stores bytes on more than one name, or whose bytes were
not reached before the walk stopped, lists its zero-byte names as `metadata`
occurrences without contents, and coverage is `unknown`.

## Concatenated archives and initramfs images

The kernel accepts several archives in one image, separated by zero padding:
for example an uncompressed early archive of CPU microcode followed by the
main archive. After each `TRAILER!!!` record, REA skips zero bytes and reads
the next archive when a `newc` or `crc` header follows at a 4-byte boundary.
`format_metadata.archive_index` tells which archive a member came from, and
hard links never join across archives.

Bytes after a trailer that are not another `newc` archive, such as the gzip,
zstd or xz stream that usually holds a distribution's main initramfs, are not
decompressed or read. The walk stops with `end_state: "trailing-data"` at
their offset and coverage is `unknown`. To inventory such a stream, decompress
it with its own tool and inspect the result.

## Format metadata

The archive's `format_metadata` (`kind: "cpio"`) records:

- `variants`: the header magics seen, `newc` and `crc`.
- `archive_count` and `record_count`: archives and headers read, including trailers and the root record.
- `end_state` and `end_offset`: where the walk stopped. `trailer` means the last archive ended with its trailer and only zero bytes followed. `trailing-data`, `eof` (the file ended at a record boundary without a trailer), `malformed`, `truncated` and `limit` leave coverage `unknown`.

Each member's `format_metadata` (`kind: "cpio-entry"`) records its archive
index, header and data offsets, stored name, file type, permission bits, uid,
gid, link count, mtime, inode and device numbers, stored size and the `crc`
checksum field. `crc` checksums are reported as stored and not verified.
`compare-artifacts` compares the file type and mode. Offsets, inode numbers
and link counts are layout, and owners and times vary between otherwise equal
builds, so it does not compare them.

## Partial, malformed and truncated archives

A file whose first header is not `newc` or `crc` is refused as malformed. After
that, the reader keeps the members it has read and reports `unknown` coverage
instead of refusing: a later header with another magic or a field that is not
eight hexadecimal digits, a name without its terminating NUL, or a
`TRAILER!!!` record that declares file bytes sets `end_state: "malformed"`; a header, name or member that runs past the end of
the file sets `end_state: "truncated"`. `end_offset` names the record's
offset.

## Reader admission

Reader admission uses `artifact_limits.cpio`: `path_bytes` (4,096 by default,
Linux `PATH_MAX`) bounds one member name or symlink target before it is read,
and `metadata_bytes` (64 MiB) bounds retained names, link targets and
per-member metadata, including omitted members and the stored hard-link
bodies of members whose names are left out. A name too long for the remaining
`metadata_bytes` allowance is refused before it is read. Every regular-file
occurrence is also charged against `artifact_limits.expanded_bytes`, including
each hard-link name that serves a shared range, because each one is hashed and
can be extracted. A limit failure retains
earlier observations and names the effective control and required increase.
An `expanded_bytes` refusal reports `boundary: capacity`, because it counts
declared stored bytes. A refusal before the last record reports
`reader_limit.lower_bound`, because later members can need more. A refusal
while serving hard-link names at the final trailer reports `required_value`.
Retry the same complete archive with the named field raised:

```sh
rea inspect-artifact initramfs.cpio --artifact-limits '{"cpio":{"path_bytes":8192}}' --json
```

The header layout follows [cpio(5)](https://man.freebsd.org/cgi/man.cgi?query=cpio&sektion=5)
and the kernel's [initramfs buffer format](https://docs.kernel.org/driver-api/early-userspace/buffer-format.html).
