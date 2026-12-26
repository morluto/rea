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

A member is listed as `unnamed/<index>.bin` when it has no name, an unsafe name
such as `..\file`, a name already used (ignoring case), or a name that would
make one path both a file and a folder. The same applies to a name with more
than 64 parts, a part over 255 bytes or more than 2,048 bytes in all, and to
names that would add more than 262,144 folders. The directory is `unnamed-2` and
so on when the archive already uses `unnamed`. The stored name stays in the
metadata.

When names spell one folder with different letter case, such as `Textures` and
`textures`, their members share the spelling that appears first.

A BSA can store file names without folder names. Unless the member data holds the
full path, those members are listed by file name alone.

| Stored as                         | Result                                    |
| --------------------------------- | ----------------------------------------- |
| Uncompressed                      | Extracted                                 |
| zlib                              | Decompressed and checked against its size |
| LZ4 (BSA 105, some version 3 BA2) | Listed with its size, bytes not extracted |
| XMem (Xbox 360 BSA)               | Listed with its size, bytes not extracted |

`declared_size` is `null` when a cut or damaged BSA member does not hold its
uncompressed size.

Texture archives (`ba2-textures`, type `DX10`) are recognized, but their
textures are not listed.

## Coverage

Coverage is `complete` when every member can be read and every byte belongs to
a table or a member. It is `unknown`, with a limitation, when a member's codec
is not decoded, a member runs past the end of the file, a member had to be
listed by index or without its folder, the texture records were not read, or bytes belong to nothing.

Name hashes are reported, not checked against the names.

## Limits

One archive can declare up to 524,288 files, and its tables can use up to 64 MiB.
This release has no runtime override for them. Every readable member counts toward
`artifact_limits.expanded_bytes` with its stored or decompressed size, whichever
is larger, even when members share the same stored bytes.
