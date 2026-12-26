# Valve VPK packages

`inspect-artifact` and `extract-artifact` read a Valve package (VPK) offline,
such as `pak01_dir.vpk`. The file name does not matter. Recognition reads the
signature `0x55AA1234` and a version of 1 or 2. Other versions, such as the one
Respawn games use, stay unrecognized. When the file ends inside the header or
the directory tree it declares, a filesystem image or other format found in the
same file takes precedence; otherwise the file is read as a cut package.

## What is read

The directory tree groups members by extension, directory and file name. Each
record gives a CRC32, a number of preload bytes that follow it in the tree, and
the place of the remaining bytes. Root `format_metadata` (`kind: "vpk"`) reports
the version, header and tree sizes, the version 2 section sizes, the member
count and the companion archives the tree refers to.

Each member's `format_metadata` (`kind: "vpk-entry"`) reports its
`declared_crc32`, record fields and `storage`:

| `storage`               | Bytes                                             |
| ----------------------- | ------------------------------------------------- |
| `tree`                  | All preload bytes, inside the directory tree      |
| `data-section`          | After the tree in this file                       |
| `tree-and-data-section` | Preload bytes joined with bytes after the tree    |
| `archive`               | A numbered companion file such as `pak01_003.vpk` |

## Companion archives

Large games keep most data in numbered files beside the `_dir.vpk`. REA does not
open them. Their members are listed with their size and CRC32, but with
`hash_status: "unavailable"` and no `source_location`, and coverage is
`unknown`. Extracting a whole package fails when any member's bytes are
elsewhere, so pass `--occurrence-id` for each member whose `hash_status` is
`verified`. A numbered file has no header of its own and is
inventoried as an unknown file.

## Limits

`artifact_limits.vpk.tree_bytes` (default 64 MiB) bounds the directory tree
before it is read. `artifact_limits.vpk.entry_count` (default 100000) bounds
listed members and follows the `artifact.member_count` setting when omitted.
`artifact_limits.vpk.path_bytes` (default 64 MiB) bounds the UTF-8 bytes of all
full member paths. The tree stores a directory name once, but each member's path
repeats it, so a small tree can expand to far more path text.
`artifact_limits.vpk.path_parts` (default 256) bounds the depth of one path.
`artifact_limits.vpk.path_nodes` (default 250000) bounds the distinct files and
directories in the package's path tree.
Members stored in this file count toward `artifact_limits.expanded_bytes`.
A refusal reports the total as `reader_limit.required_value`. If the read stopped
partway through the tree, `reader_limit.lower_bound` counts only the members
before that point.
The failure keeps the header facts and the members, in tree order, that fit the
allowance.

## Limitations

- Declared CRC32 values and the version 2 MD5 and signature sections are not
  checked.
- A member that extends past the end of the file, or past the data section a
  version 2 header declares, is listed without bytes.
- A version 2 size that disagrees with the file, or a tree that ends before its
  declared size, is reported as a limitation.
- A damaged tree record, a file that ends inside the tree, `entry_count`,
  `path_bytes`, `path_parts` or `path_nodes` stops the read. The failure keeps
  the header facts and the members before that point as partial Evidence with
  `unknown` coverage. A member whose own record or preload bytes are cut is not
  listed.
- Maps, materials, models and compiled resources inside a package are not
  decoded.

## CLI

```sh
rea inspect-artifact ./pak01_dir.vpk --detail summary --evidence_output vpk-evidence.json --json
rea extract-artifact ./pak01_dir.vpk --occurrence-id occ_... --json
```

## Verification scope

Synthetic packages cover both versions, all four storage kinds, absent names,
damaged records, cut files and each limit. No game package was used.
