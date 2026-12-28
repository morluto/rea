# Linux romfs filesystem images

`inspect-artifact` and `extract-artifact` read Linux romfs (`-rom1fs-`)
filesystem images offline on macOS, Linux, and Windows. REA reads local bytes
directly without mounting the image, calling an external tool, or executing
anything inside it.

The leading eight bytes `-rom1fs-` identify romfs regardless of filename.
Reading the fixed superblock fields requires 16 bytes. For example, if the
file ends just after the signature, `rea inspect-artifact image --json`
reports `details.failure_kind: "truncated"` with `field: "superblock"`,
`available_bytes: 8` and `required_bytes: 16`. A file that ends inside the
signature, such as the seven-byte prefix `-rom1fs`, is reported the same way
with `field: "magic"` and `required_bytes: 8`. Recover the complete image
before retrying.

The same reader serves CLI and MCP. The root is an archive with unknown
executable architecture. `open_binary` reports `format: "romfs"`.

## Superblock facts

The root occurrence's `format_metadata` (`kind: "romfs"`) records:

- `volume_name` and `volume_name_hex`: the NUL-terminated volume name padded to
  a 16-byte boundary. Valid UTF-8 names populate `volume_name` (`volume_name_hex: null`);
  non-UTF-8 byte sequences set `volume_name: null` and preserve the raw bytes in
  `volume_name_hex`. If the alignment padding after a volume or entry name
  contains nonzero bytes, the inventory reports one such file offset and marks
  coverage `unknown` even when both checksums are valid.
- `full_size`, `file_size`, and `trailing_bytes`: the declared 32-bit big-endian
  filesystem size from the superblock, the observed carrier file size, and any
  bytes following `full_size`. Zero padding ending at the next 1024-byte
  boundary is verified and accepted. Other trailing bytes or a truncated image
  (`file_size < full_size`) add a limitation and leave coverage `unknown`.
- `superblock_checksum`: the declared 32-bit checksum word at offset `0x0c`,
  the computed 32-bit big-endian word sum over `min(512, full_size)` bytes
  (`null` when truncated inside that window), and `valid` (`computed_sum === 0`
  on a 4-byte-aligned window). A mismatch adds a limitation and leaves coverage
  `unknown`.
- `first_header_offset`: byte offset immediately after the 16-byte-padded volume
  name where the root inode header starts. The reader follows root hardlinks
  through `spec_info` and starts the root directory's child chain at the
  resolved directory's `spec_info`. If the resolved header has another type,
  the reader treats the chain at `first_header_offset` as the root entries.
- Walk summary counts: `directory_count`, `file_count`, `symlink_count`,
  `hardlink_count`, `special_node_count`, and `invalid_header_checksum_count`.

## Entries and special nodes

Each file header is 16-byte aligned and verified by its 32-bit big-endian word
sum across the 16-byte header and padded filename. An invalid header checksum is
recorded on the entry, counted in `invalid_header_checksum_count`, and leaves
coverage `unknown`.

- **Directories** (type `1`): listed as `directory` entries; `.` and `..`
  self/parent headers are skipped during child traversal.
- **Regular files** (type `2`): listed as `file` entries with `executable` from
  header bit 3 (`0x08`) and served as positional carrier ranges. Files whose
  declared range extends past `full_size` or `file_size` remain listed with a
  truncation limitation and are refused on `open()`. Extracted regular files
  (such as uClinux `bflt` or ELF binaries) are classified by content.
- **Symbolic links** (type `3`): REA records a complete target of up to
  4,096 bytes in `link_target` (raw `hex`, plus `text` for valid UTF-8).
  If the target is longer or extends past the available image, the link
  stays listed without `link_target`. Check the entry's limitations for
  the reason. Even a 4,097-byte target yields no prefix. Inventory coverage becomes
  `unknown`, and the walk continues. Extraction writes regular files
  without creating or following symbolic links.
- **Hard links** (type `0`, excluding `.` and `..`): listed as `metadata`
  entries with their target header offset in `spec_info` and a limitation,
  without dereferencing. `hardlink_target` names the logical path of the listed
  entry at that offset, or is `null` when the header is not a listed entry or
  the expanded path allowance was spent before the target was resolved.
  Zero, unaligned, or out-of-range targets retain their offsets and make
  coverage `unknown` without discarding other entries.
  Artifact comparison compares a hard link by `hardlink_target`, so a link
  moved to another file is a change, and a `null` target is unknown.
- **Block devices, character devices, sockets, and FIFOs** (types `4` through
  `7`): omitted via traversal omissions (`block-device`, `character-device`,
  `socket`, `fifo`) and counted in `special_node_count`.

Unsafe filenames (empty, containing `/`, `\`, or a control
character, or a root directory such as `C:` that Windows reads as a drive) are
renamed to `entry-<index>`. REA normalizes safe names to Unicode NFC before
checking for sibling collisions. A later collision gains a numeric suffix.
Percent escapes such as `%2e` are literal filename text. `source_path` and
`format_metadata.source_name` keep the stored name. A filename that is not
strict UTF-8 is shown as Latin-1 in `source_name`, and
`format_metadata.source_name_bytes_hex` keeps its stored bytes. Artifact
comparison compares `source_name_bytes_hex`, so a name stored as byte `e9` and
one stored as UTF-8 `c3a9` differ even though both read as `é`.

## Match a logical path to its stored name

Two distinct UTF-8 names can produce the same logical path. For example,
`c3 a9` (é) and `65 cc 81` (e followed by a combining acute accent) both
normalize to `é`. As the only two regular files in the root, in that order,
they appear as `é` and `é-1` even with `complete` coverage. Check
`format_metadata.source_name` for the original spelling. Both names are
valid UTF-8, so neither entry includes `source_name_bytes_hex`.

If two images each contain just one of these names with identical file
contents, `compare-artifacts` pairs the entries at `é` and reports a
`metadata` change. The root also changes because the stored bytes differ.

## Check a file range in a padded image

Check both the length and contents of the padding. For a filesystem with
`full_size: 144`, zero padding to 1,024 bytes can give complete coverage.
Padding to 1,023 or 2,048 bytes instead leaves coverage unknown. A single
nonzero byte at offset 1,023 in the 1,024-byte carrier also leaves coverage
unknown, even though `trailing_bytes` is still 880. A file wholly inside
the filesystem can retain `hash_status: "verified"` in all four cases.

A valid superblock checksum and accepted zero padding can coexist with an
unreadable file. Inspect the entry before extracting it.

```sh
rea inspect-artifact ./image.romfs --detail complete --json
```

For example, a 1,024-byte carrier with `full_size: 144` has 880 trailing
bytes. A file starting at offset 128 can occupy at most 16 bytes before the
filesystem ends. If the entry declares 32 bytes, its range ends at 160.
REA lists the file with a range limitation and reports `unknown` coverage.
Extraction fails even though the carrier contains bytes through offset 159.
Recover an image whose declared filesystem contains the entire file.
Adding more padding cannot repair the entry.

Inside `full_size`, every byte from `first_header_offset` through the available
filesystem end must belong to a visited header, a visited regular file or
symlink payload, or zero 16-byte alignment padding following an unaligned file
or symlink payload. Unaccounted gaps between entries or after the last visited
entry, nonzero alignment padding bytes, and overlapping visited header or
payload ranges add a limitation and leave coverage `unknown`. Disjoint
out-of-order entries with no gaps or overlaps still allow `complete` coverage.

## Bounded work

Every visited header offset is tracked in a set; cyclic traversal pointers,
unaligned offsets, and out-of-range traversal header offsets stop
the directory walk. Entries, omissions and superblock facts read before that
point are still listed, coverage is `unknown`, and a limitation names the
malformed pointer. A ceiling below, or `artifact_limits.expanded_bytes`, also
keeps the entries listed before it and then fails the traversal with that
limit. Traversal enforces five release-fixed representation ceilings:

- Directory nesting depth: 64 levels (`The romfs directory depth allowance`)
- Visited headers: 65,536 entries (`The romfs entry count allowance`)
- Single volume or entry name: 1,024 bytes (`The romfs filename byte allowance`)
- Aggregate expanded logical and source path bytes, including each resolved
  `hardlink_target`: 16 MiB (`The romfs expanded path allowance`)
- Aggregate raw bytes of retained symlink targets: 16 MiB
  (`The romfs symlink target byte allowance`)

Readable regular file bytes also share `artifact_limits.expanded_bytes`.
