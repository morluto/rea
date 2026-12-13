# OLE compound file containers

`inspect-artifact` and `extract-artifact` recognize a Microsoft Office
Compound File Binary container (magic `D0 CF 11 E0 A1 B1 1A E1`, format
`compound-file`), under any file name. Jump Lists (`*.automaticDestinations-ms`,
`*.customDestinations-ms`), thumbnails caches (`Thumbs.db`) and many installers
are this container.

REA reads the container's structure offline: the header, the allocation
tables it declares and every directory entry those chains reach. It reports
each entry's declared name, type, parent, tree links, starting sector and
declared size. It does not interpret any stream's bytes.

```sh
rea inspect-artifact ./f01b4d95cf55d32a.automaticDestinations-ms --json
rea extract-artifact ./Thumbs.db --json
```

## Container facts

Root `format_metadata` has kind `compound-file`:

| Field                       | Meaning                                                                         |
| --------------------------- | ------------------------------------------------------------------------------- |
| `major_version`             | Header major version; 3 or 4                                                    |
| `sector_bytes`              | Sector size from the header's sector shift                                      |
| `mini_sector_bytes`         | Mini-sector size; null when the shift names a size past the offset bound        |
| `fat_sector_count`          | FAT sectors actually read; a rejected id is not counted                         |
| `difat_sector_count`        | DIFAT sectors read from the declared chain                                      |
| `directory_entry_count`     | Entries across the directory chain                                              |
| `stream_count`              | Directory entries of stream type                                                |
| `storage_count`             | Directory entries of storage type                                               |
| `root_storage_count`        | Root storage records reached                                                    |
| `unallocated_entry_count`   | Directory slots with declared type 0                                            |
| `orphan_entry_count`        | Nonzero-type entries unreachable from the root tree                             |
| `unreadable_entry_count`    | Entries declaring an object type the format does not define                     |
| `broken_chain_count`        | Chains that leave the file, revisit a sector or stop short of the declared size |
| `unlisted_fat_sector_count` | FAT sectors the header count does not list in the DIFAT                         |

## Entry facts

Each nonzero-type entry after the root has `compound-file-entry` metadata.
An undefined type still carries its original type byte. A detached record of
that type counts toward both `unreadable_entry_count` and `orphan_entry_count`.

| Field                                    | Meaning                                                                      |
| ---------------------------------------- | ---------------------------------------------------------------------------- |
| `index`                                  | Position in the directory table                                              |
| `role`                                   | `storage`, `stream`, `root-storage` or `undefined-type`                      |
| `declared_type`                          | The type byte as stored                                                      |
| `declared_name`                          | The declared name, or null when its length or encoding is invalid            |
| `parent_index`                           | Parent directory index, or null for a detached entry                         |
| `left_sibling`, `right_sibling`, `child` | Tree links, null when free                                                   |
| `starting_sector`                        | First sector of a stream, or null                                            |
| `stream_size`                            | Declared stream size in bytes, or null                                       |
| `storage`                                | `fat`, `mini` or `empty`; a derived classification for streams               |
| `contiguous`                             | Whether the FAT chain is contiguous; only meaningful for a FAT-backed stream |

A storage's own start and size fields are stale in the format, so they are
null there rather than published. Mini-stream contents are not resolved: a
`storage: "mini"` stream is listed as a declaration without a byte range. A
stream whose chain leaves the file, revisits a sector or stops short of its
declared size is reported per entry and counted in `format_metadata`.

A stream nested under more than 64 storages keeps its parent link and
declared name. The inventory uses an ordinal label for the entry and
reports the stream as metadata. That label cannot be used to extract
the stream. The depth limit applies to path expansion and leaves
reachability counts intact.

## What is not read

This reader inventories declarations. A Jump List's `DestList`, a shell link's
target, and thumbnail or document bytes stay opaque. Mini FAT chaining,
`DestList` and `CustomDestinations` entry tables, and embedded Shell Link
decoding are not included. Entry names outside the root tree are listed as
orphans with no path.

## Failures and limitations

A file shorter than the 512-byte header is refused, as is a header whose byte
order is not `0xFFFE`, whose major version is not 3 or 4, or whose sector shift
is not the one that version uses. Each refusal names its offset and field. A fixed ceiling stops the container before allocation: see
[analysis settings, limits, and recovery](../../reference/limits-and-recovery.md).
Coverage becomes `unknown` when a stream the inventory would list cannot be
resolved.
