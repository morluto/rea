# Minecraft region files

`inspect-artifact` and `extract-artifact` read a Minecraft Java Edition region
file offline. This covers Anvil files (`.mca`) and the older McRegion files
(`.mcr`), which share the same container layout. The region is inventoried as
a container, and each stored chunk is a member that can be hashed and
extracted. Nothing is decompressed, and the NBT inside a chunk is not decoded.

```bash
rea inspect-artifact r.0.0.mca --detail complete --json
rea extract-artifact r.0.0.mca --output-root /absolute/new/directory --json
```

## Detection

The format has no magic number, so detection checks the 8 KiB header instead of
the file name. Every used location must start after the header, own at least one
sector and overlap no other chunk. A region also needs one of these:

- The chunk at sector 2 has a known compression type and a length that fits its
  sectors.
- Every used location has a timestamp from 2010 or later.

A file whose chunks run past its end needs both. A region without any chunk is
not recognized, because its header is only zeros. A region with overlapping
chunks is not recognized either.

## What the root reports

The root's `format_metadata` (`kind: "anvil-region"`) gives the file size, the
number of sectors and free sectors, the number of chunks the location table
names, and the number of chunks listed as members. `external_chunks` names the
chunks that the game stored in separate files.

## Members

Each member is named `chunks/<x>.<z>.<suffix>`. The coordinates run from 0 to 31
and are relative to the region. For world chunk coordinates, multiply the region
coordinates in the file name (`r.<x>.<z>.mca`) by 32 and add them.

| Compression type | Suffix  | Stored bytes                                     |
| ---------------- | ------- | ------------------------------------------------ |
| 1                | `.gz`   | GZip                                             |
| 2                | `.zlib` | Zlib, the usual type                             |
| 3                | `.nbt`  | Uncompressed NBT                                 |
| 4                | `.lz4`  | LZ4                                              |
| 127              | `.bin`  | A custom type; its name comes first in the bytes |
| Any other        | `.bin`  | Unrecognized, reported as a limitation           |

A member holds the payload only. The 4-byte length and the compression type
byte before it are left out. Its `format_metadata` (`kind: "anvil-chunk"`) gives
the coordinates, sector range, last update timestamp (seconds since 1970) and
compression type.

## Coverage

Coverage is `complete` only when every byte is accounted for. It is `unknown`,
with a limitation, in these cases:

- Free sectors belong to no chunk. The game does not clear a sector when it
  moves or deletes a chunk, so older chunk data can remain there. Regions from
  played worlds often have some.
- Nonzero bytes follow a payload inside the chunk's own sectors. Zero padding
  there is normal and is not reported.
- Bytes after a payload were not checked, because the
  `artifact_limits.expanded_bytes` allowance ran out. All chunks share it.
- A chunk is stored in a separate `.mcc` file because it is too large for the
  region. That file is not opened.
- A chunk has a zero length, declares more bytes than its sectors hold, or runs
  past the end of the file. It is not listed.
- A chunk uses an unrecognized compression type. Its bytes are still listed.
