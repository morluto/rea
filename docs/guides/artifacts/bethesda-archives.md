# Bethesda archives

`inspect-artifact` and `extract-artifact` read the game archives used by
Bethesda titles offline: `.bsa` archives of versions 103, 104 and 105, and
`.ba2` archives of versions 1, 2, 3, 7 and 8. The archive is inventoried as a
container, and each packed file is a member that can be hashed, classified and
extracted. Nothing is executed.

```bash
rea inspect-artifact "Example - Main.bsa" --detail complete --json
rea extract-artifact "Example - Main.ba2" --output-root /absolute/new/directory --json
```

Detection reads the header, so the file name does not matter. The older
Morrowind `.bsa` layout has a different header and is not recognized.

## What the root reports

The root's `format_metadata` (`kind: "bethesda-archive"`) gives:

- `variant`: `bsa`, `ba2-general` or `ba2-textures`.
- `version`, the declared file count and the file size.
- `codec`: how the archive packs its compressed members (`zlib`, `lz4` or
  `xmem`). It is a property of the archive, not proof that a member is
  compressed.
- For a BSA, the directory count and the raw archive and content flags.

## Members

Members keep their stored path with `/` separators. Each member's
`format_metadata` (`kind: "bethesda-archive-entry"`) gives its index, name as
stored, name hash bytes and compression. A name that is not valid UTF-8 is read
as Windows-1252, and `stored_name_hex` keeps its original bytes.

A member with no name, an unsafe name such as `..\file`, or a name already used
(ignoring case) is listed as `unnamed/<index>.bin`, or under
`unnamed-2` and so on when the archive already uses that name. Its stored name stays in the
metadata.

| Stored as                         | Result                                    |
| --------------------------------- | ----------------------------------------- |
| Uncompressed                      | Extracted                                 |
| zlib                              | Decompressed and checked against its size |
| LZ4 (BSA 105, some version 3 BA2) | Listed with its size, bytes not extracted |
| XMem (Xbox 360 BSA)               | Listed with its size, bytes not extracted |

Texture archives (`ba2-textures`, type `DX10`) are recognized, but their
textures are not listed.

## Coverage

Coverage is `complete` when every member can be read and every byte belongs to
a table or a member. It is `unknown`, with a limitation, when a member's codec
is not decoded, a member runs past the end of the file, a member had to be
listed by index, the texture records were not read, or bytes belong to nothing.

Name hashes are reported, not checked against the names.

## Limits

One archive can declare up to 524,288 files, and its tables can use up to 64 MiB.
This release has no runtime override for them. Decompressed member bytes share
`artifact_limits.expanded_bytes`.
