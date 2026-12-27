# tar and gzip-compressed tar archives

`inspect-artifact` and `extract-artifact` read POSIX tar archives, stored or
wrapped in gzip, without running `tar` or any other tool. This covers Linux
release tarballs (`.tar`, `.tar.gz`, `.tgz`) and Unity `.unitypackage` files,
which are gzip-compressed tar archives of `<guid>/asset`, `<guid>/asset.meta`
and `<guid>/pathname` members.

REA checks file bytes regardless of the file name. A tar inventory starts
with a 512-byte ustar or GNU header with a valid checksum. It can also start
with the volume label that GNU `tar -V` writes. That block has typeflag `V`,
a valid checksum, no magic and zeros from the magic field to its end. A validated
header takes precedence over a ZIP, iNES or PlayStation signature in the
first member name. If bytes in another archive resemble a damaged tar header,
REA continues checking the other formats before reporting a tar error.

For a gzip member (RFC 1952), REA checks the first decompressed block. A gzip stream
that does not hold tar is not claimed. A gzip header that sets any reserved
flag bit (`0x20`, `0x40` or `0x80`) is not claimed as tar, even when its
decompressed payload holds a tar archive.

## What inventory reports

Each regular file, directory and symbolic link is an occurrence. Names come
from, in order: a pax `path` record, a GNU `L` long-name record, or the ustar
`prefix` and `name` fields. Empty and `.` folder segments, such as a leading `./` or the
`src/./` that `tar -cf x.tar src/.` writes, are dropped from the logical path
and kept in `source_path`. A pax `path`, `linkpath`, `uname` or `gname`
value that is not UTF-8 is read as Latin-1 with a limitation giving its raw
bytes, whether or not the header declares `hdrcharset=BINARY`; GNU tar
writes such names without it. A named `SCHILY.xattr.*` record can contain
arbitrary attribute bytes, as in archives written by bsdtar (libarchive).
REA checks the record framing and skips the attribute without displaying or
restoring it. REA also accepts Latin-1 in `GNU.sparse.name`. It does not report
the values of `GNU.dumpdir`, `GNU.volume.label` and `GNU.volume.filename`, so
they can hold any bytes. Other pax values must be UTF-8. Member contents are
hashed and classified like ZIP members, so an ELF, Godot PCK or
UnityFS member inside a tarball is named by its format.

Directory, symbolic link, device and FIFO headers store no data blocks, as
POSIX ustar specifies, even when their size field is nonzero. The next header
is read directly after them. A GNU typeflag `D` folder record is the exception:
its data is skipped. A hard link keeps its declared size, because a
pax archive may store a body for it.

The root occurrence's `format_metadata` (`kind: "tar"`) records:

- `compression`: `none` or `gzip`.
- `dialects`: the header magics seen (`ustar`, `gnu`). A volume label without a magic counts as `gnu`.
- `pax_headers` counts pax headers separately. `member_count` counts listed members and excludes traversal omissions.
- `tar_stream_bytes`: tar bytes examined, which is the decompressed size for gzip.
- `end_state` and `end_offset`: where the walk stopped. `end-marker` means two consecutive 512-byte zero blocks. `eof` means the stream ended at a header boundary without reaching a zero block. When the walk encounters a zero block at a header boundary, `end_offset` identifies the first block of that marker attempt. `malformed` and `truncated` are described below.
- `trailing_nonzero_bytes`: the sum of non-zero bytes after the first zero block in the tar stream and any non-zero bytes after the gzip stream.

For example, compress a tar archive with `41 42 00 43` after its end
marker, then append `58 59 00` to the gzip file. The count is `5`.
Check both limitations to locate the bytes. The tar limitation counts
three and gives the marker offset in the decompressed stream. The gzip
limitation counts two and gives the file offset where the gzip stream
ends.

Each member's `format_metadata` (`kind: "tar-entry"`) records its header and
data offsets in the tar stream, typeflag, permission bits, uid, gid, user and
group names, mtime and decoded link name. `compare-artifacts` compares the
typeflag, mode and stored link target. Owners and times vary between
otherwise equal builds, so it does not compare them. For stored tar,
`source_location` is the member's byte range in the file. For gzip, offsets
are positions in the decompressed stream, so `source_location` is null.

Coverage is `complete` only when the walk reached the end-of-archive marker
and only zero bytes follow it. Check the traversal limitations even
when `end_state` is `end-marker`.

For example, take a ustar archive with a three-byte file `a` and a link
`b` to `a`. A symbolic link (typeflag `2`) gives `member_count: 2` and a
`symlink` occurrence for `b`. With a hard link (typeflag `1`) carrying no
data, `member_count` drops to 1 and a limitation names the omitted `b`.
Both archives reach the marker at offset 1536. Only the hard link makes
the inspection partial.

## Compare symlinks with matching display names

For a symbolic link, check `link_target.hex` on the occurrence when
`format_metadata.link_name` looks identical across two archives. For
example, a pax `linkpath` containing `e92e78` in hex displays as `é.x`
after Latin-1 decoding. Its `link_target.text` is `null` because the bytes
are invalid UTF-8. A UTF-8 target of `é.x` has the same display name but
stores `c3a92e78`. For otherwise identical symlinks at the same path,
`compare-artifacts` reports a `content` change.

## Check for a second archive after the end marker

Concatenating two complete tar files preserves the first end marker.
For example, take two 2,048-byte archives, each with one three-byte
file and two zero blocks. The first contains `a.txt` and the second
contains `b.txt`. Inspecting the concatenation reports 4,096
`tar_stream_bytes` but lists only `a.txt`. The same result is possible
when each archive is compressed separately and the gzip streams are
concatenated.

Check `end_offset` and `trailing_nonzero_bytes` together. Here the
first marker starts at offset 1,024 and coverage is `unknown`. The
nonzero count excludes zero bytes within the second archive, so it
cannot tell you where that archive starts. Inspect the two original
archives separately to inventory both files.

## Partial, malformed and truncated archives

If an uncompressed file ends inside the first 512-byte header, REA can
still identify tar once the complete dialect marker is present (263 bytes
for ustar or 265 for GNU). If the numeric fields and stored checksum are
readable, the header takes precedence over a format signature in the first
member name. A marker alone is a fallback after checking the other formats.
For example, an ar member can contain `ustar` at byte 257 of the archive.

Inspection reports a truncated header at offset 0 with the available byte
count and the 512 bytes required. REA can verify the checksum only with
the full header. Retrieve the complete archive before retrying. Padding
the header cannot recover its missing fields.

A complete first header with a bad checksum is malformed. Neither failure
produces an inventory. After the first valid header, the reader keeps what
it has read and reports `unknown` coverage instead of refusing:

- A later header that fails its checksum, has no ustar magic and is not a volume label, or holds a malformed pax record sets `end_state: "malformed"` at that header's offset.
- A per-file pax header, GNU long name or long link that follows another of the same type before the member they describe sets `end_state: "malformed"` at the second one. Readers disagree on which applies: GNU tar 1.35 uses the later one, Python 3.13 `tarfile` merges them with the earlier header winning for a repeated key, and libarchive 3.8 refuses a repeated pax header and reports a repeated long name or long link as damage.
- A member whose data runs past the end of the stream is not listed. A header cut off by the end of the stream, or a gzip stream that ends early, sets `end_state: "truncated"`.
- Corrupt deflate data or a gzip CRC mismatch sets `end_state: "malformed"`. Members whose bytes were fully decompressed before that point are kept.
- A missing or short second zero block sets `end_state: "truncated"`. A full second block containing non-zero bytes sets `end_state: "malformed"`. A complete end marker after a per-file pax header, GNU long name or long link also reports `malformed` when the member it describes is missing. Earlier members remain available with `unknown` coverage.
- Non-zero padding after member data or an extended header makes coverage `unknown`. The limitation gives the first such byte's offset in the uncompressed tar stream. The member remains readable, and padding does not contribute to `trailing_nonzero_bytes`.
- Non-zero bytes after the first zero block are counted and named in a limitation, including any in an invalid second block.

### Distinguish missing member padding from a missing end marker

A member can remain readable when the archive ends after its last data
byte but before its block padding is complete. For example, take an
uncompressed tar with a 512-byte header, a one-byte file, 511 padding
bytes and two zero blocks. Inspecting these prefixes keeps the file in
all four inventories.

| Captured bytes | Last complete part | `end_state`  | `end_offset` | Coverage   |
| -------------- | ------------------ | ------------ | ------------ | ---------- |
| 513            | File contents      | `truncated`  | 513          | `unknown`  |
| 1024           | Member padding     | `eof`        | 1024         | `unknown`  |
| 1536           | First zero block   | `truncated`  | 1024         | `unknown`  |
| 2048           | Both zero blocks   | `end-marker` | 1024         | `complete` |

Check `end_state` alongside `end_offset` before concluding the walk
finished. The last three captures report the same offset even though
only the last includes the full marker.

## Members that are not read

Hard links, character and block devices, FIFOs, sparse members and vendor
typeflags are reported as traversal omissions, which make coverage `unknown`.
The reader recognizes GNU typeflag `S` and the pax keys `GNU.sparse.*`,
`SCHILY.realsize` and `SUN.holesdata`. Stored bytes alone can omit holes or
include padding where a reader should return zeros. REA skips the stored
payload and continues with the next member. A GNU volume label and the
archive's own `./` root carry no occurrence. Pre-POSIX (v7) headers without
the ustar magic are unsupported. So are the continuation headers
that start the second and later volumes of a `tar -M` set.

A GNU incremental backup (`tar -g`) also lists the names each folder held: in GNU
format after a typeflag `D` folder record, in POSIX format in the pax record
`GNU.dumpdir`. REA reports the folders but not these lists. They can
record renames and name unchanged files that the archive does not contain, so a
limitation counts them and coverage is `unknown`.

Unsafe member paths are handled as they are for ZIP. An absolute path, a
`..` component, a member name that ends in `/.` or a NUL refuses inventory with a path error, and
extraction never writes outside its fresh output root.

For GNU pax sparse members, `GNU.sparse.name` supplies the path in the omission.
The stored name still determines how much data to skip. The reader passes
a sparse name such as `./` through the usual path checks even when a regular
directory of that name would stand for the archive root. When a local pax path
uses Latin-1, the traversal limitations keep the omitted name's original bytes
in hexadecimal.

## Resource bounds

- Recognition looks past gzip extra fields, names and comments within the
  same prefix bound used for a maximal RFC 1952 extra field and the compressed
  tar header probe. The inflated probe remains bounded.
- Gzip decompression, including the preparation pass, is charged to the archive plaintext-work allowance `artifact_limits.expanded_bytes`. Its default is the larger of 256 MiB and 500 times the file size.
- Members opened in archive order share one forward decompression. A member opened out of order starts a new decompression, which is charged again.
- `artifact_limits.tar.extended_header_bytes` (default 1 MiB) bounds one pax or GNU long-name record.
- `artifact_limits.tar.metadata_bytes` (default 64 MiB) bounds retained member metadata: a fixed 512 bytes per member plus its path, link, and extended PAX owner names. A refusal reports either field in `details.reader_limit`.
- A reader serves at most four member streams at once.

## CLI

Save the inventory to a new Evidence bundle in the current directory.

```sh
rea inspect-artifact Pixelorama-Linux-64bit.tar.gz --detail summary \
  --evidence_output release.evidence.json --json
```

A new CLI process needs both the bundle and the record to read. Replace
`PARENT_ID` with `summary.normalized_result.parent_evidence_id` from the
command above to page the archive and its members by logical path.

```sh
rea inspect-analysis-view '{
  "source": {"kind":"evidence-file","path":"release.evidence.json","evidence_id":"PARENT_ID"},
  "view": {"kind":"inventory","collection":"occurrences","fields":["logical_path"],"offset":0,"limit":20}
}' --json
```

For each subsequent page, set `offset` to the previous response's
`normalized_result.coverage.next_offset`. Stop when it is `null`.

To extract a Unity package into a fresh output directory, run

```sh
rea extract-artifact UniVRM-0.131.4_efd2.unitypackage --json
```

## Verification scope

Synthetic fixtures, built in the tests from the POSIX ustar layout, cover
stored and gzip archives, pax paths, GNU long names, ustar prefixes,
symbolic links, omitted devices, FIFOs and hard links, header-only members
that declare a size, a corrupt later header, trailing data, a truncated
member, a cut gzip stream, a corrupt first header and the expansion
allowance. Public release files checked: the
Pixelorama v1.2.4 Linux tarball (39 members, including an ELF executable and
a Godot PCK) and the UniVRM 0.131.4 `.unitypackage` (3,091 members). Both
reported complete coverage. xz, bzip2 and zstd wrappers are not read. The
`.unitypackage` `pathname` mapping is not projected.
