# cpio archives and Linux initramfs images

`inspect-artifact` and `extract-artifact` read cpio archives, stored or wrapped
in gzip, without running `cpio` or any other tool. This covers Linux initramfs
and initrd images, the ramdisks inside FIT and Android boot images once
extracted, RPM payloads and other cpio streams.

Detection uses the bytes, not the file name. A file is `cpio` when it starts
with a header in one of three ASCII dialects, or when it is a gzip member
(RFC 1952) whose first decompressed bytes are one:

- `newc` (magic `070701`): the SVR4 "new ASCII" format, thirteen 8-digit
  hexadecimal fields. Linux initramfs and RPM use it.
- `crc` (magic `070702`): `newc` with a data checksum.
- `odc` (magic `070707`): the POSIX.1 portable format, octal fields.

Leading bytes that carry one of these magics but have a field that is not a
number are refused with that reason. The old binary format (magic `0x71c7`) is
not read.

## Concatenated archives and segments

The kernel accepts several archives in one initramfs, separated by zero
padding, each optionally compressed. dracut and mkinitramfs on x86 write an
uncompressed early-microcode archive followed by the compressed root archive.
The reader follows the same rule: after an archive's `TRAILER!!!` member it
skips zero padding and continues with whatever follows.

- Another cpio header continues the walk in the same stream.
- A gzip member starts a new segment, read by decompressing it forward.
- A zstd, xz, lz4, bzip2, LZMA or LZO stream is named in a limitation with its
  file offset and is not read. Coverage is then `unknown`.
- Any other non-zero bytes are counted in `trailing_nonzero_bytes` and named in
  a limitation.

Members from all segments form one inventory. Each member's `format_metadata`
names its segment.

## What inventory reports

Each regular file, directory and symbolic link is an occurrence. A symbolic
link's target is stored as its data and is reported as `link_target`, never
followed. A leading `./` is dropped from the logical path and kept in
`source_path`; the archive's own `.` directory has no occurrence. A name that
is not UTF-8 is decoded as Latin-1 with a limitation giving its raw bytes.
Member contents are hashed and classified like ZIP and tar members, so an ELF,
a kernel module or a firmware blob inside an initramfs is named by its format.

The root occurrence's `format_metadata` (`kind: "cpio"`) records:

- `segments`: for each segment in file order, its file `offset`,
  `compression` (`none` or `gzip`), the header `dialects` seen, the number of
  `archives` and members, the `stream_bytes` examined (decompressed for gzip),
  and where the walk stopped (`end_state`, `end_offset`). `trailer` means the
  segment's last archive ended with its `TRAILER!!!` member. `eof` means the
  stream ended at a header boundary without one.
- `member_count`, `trailing_nonzero_bytes` and `checksum_mismatches`.

Each member's `format_metadata` (`kind: "cpio-entry"`) records its segment,
dialect, header and data offsets in the segment's stream, inode, permission
bits, uid, gid, link count and mtime. For the `crc` dialect it also records
the declared checksum and, for regular files, the sum of the data that REA
computed; a mismatch is a member limitation and counts in
`checksum_mismatches`. GNU cpio and libarchive write 0 for other members, so
only regular files are checked. `compare-artifacts` compares the permission
bits; owners, times, inodes and link counts vary between otherwise equal
builds. For stored segments, `source_location` is the member's byte range in
the file. For gzip segments, offsets are positions in the decompressed stream,
so `source_location` is null.

Coverage is `complete` only when every segment ended at a trailer, nothing but
zero bytes follows, and no member was omitted.

## Members that are not read

Character and block devices, FIFOs, sockets and members with an unknown file
type are traversal omissions, which make coverage `unknown`. In `newc` and
`crc` a hard-linked file stores its data once, with one of its names (GNU cpio
writes it with the last). Its other names, stored with no data, are reported
as omissions; the name that stores the data is a regular member. In `odc` each
name stores its own copy, so each is a member.

Unsafe member paths are handled as they are for ZIP and tar. An absolute path,
a `..` component or a NUL refuses inventory with a path error, and extraction
never writes outside its fresh output root.

## Partial, malformed and truncated archives

A first header that is invalid refuses the file as malformed cpio. After that,
the reader keeps what it has read and reports `unknown` coverage instead of
refusing:

- A later header without a cpio magic, with a field that is not a number, or
  whose name is not NUL-terminated sets `end_state: "malformed"` at its offset.
- A member whose data runs past the end of the stream is not listed, and a
  header or name cut off by the end sets `end_state: "truncated"`.
- A stream that ends at a header boundary without a trailer sets
  `end_state: "eof"`.
- Corrupt deflate data or a gzip CRC mismatch sets `end_state: "malformed"`;
  members whose bytes were fully decompressed before that point are kept.

## Resource bounds

- Gzip decompression, including the preparation pass, is charged to the archive plaintext-work allowance `artifact_limits.expanded_bytes`. Its default is the larger of 256 MiB and 500 times the file size.
- Members of one gzip segment opened in archive order share one forward decompression. A member opened out of order starts a new decompression of its segment, which is charged again.
- `artifact_limits.cpio.name_bytes` (default 64 KiB) bounds one member name or symbolic link target read into memory.
- `artifact_limits.cpio.metadata_bytes` (default 64 MiB) bounds retained member metadata: a fixed 512 bytes per member plus its path and link bytes. A refusal reports either field in `details.reader_limit`.
- For the `crc` dialect, preparation reads every regular file's data once to check its sum.

## CLI

```sh
rea inspect-artifact /boot/initramfs-6.12.0.img --detail summary \
  --evidence_output evidence/initramfs.json --json
rea extract-artifact rootfs.cpio --json
```

Use `inspect_analysis_view` with the retained Evidence ID to page members
without reading the whole inventory inline.

## Verification scope

Synthetic fixtures, built in the tests from the cpio(5) layouts, cover the
three dialects, gzip archives, an uncompressed archive followed by a gzip one,
two archives in one stream, an unread zstd segment, data after the trailer,
hard links, crc checksums, FIFOs and devices, a leading `./`, a corrupt later
header, a truncated member, a missing trailer, a corrupt first header and the
name and expansion limits. Archives written by GNU cpio 2.15 in the `newc`,
`crc` and `odc` dialects, gzip-compressed, and concatenated in the dracut
layout were checked by hand against `cpio -itv`. Other writers, such as
libarchive's `bsdcpio` and the kernel's `gen_init_cpio`, were not tested.
