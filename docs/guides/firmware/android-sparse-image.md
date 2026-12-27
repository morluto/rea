# Android sparse images

`inspect-artifact` and `extract-artifact` recognize an Android sparse image
(`system.img`, `vendor.img`, `super.img` and other partitions from factory
images and fastboot packages) by its little-endian `0xED26FF3A` magic,
independent of the file name. They read the sparse header and chunk table and
expand one raw partition image offline. No host tool such as `simg2img` runs,
nothing is decompressed and nothing is mounted.

The same domain facts and artifact reader serve CLI and MCP. The root is an
archive with unknown executable architecture. Major version 1 is supported; a
readable major version other than 1 is refused.

```sh
rea inspect-artifact ./system.img --json
rea extract-artifact ./system.img --json
```

With MCP, `open_binary` then `inspect_artifact`, and `extract_artifact` to
write the expanded image.

## When the partition is inside a ZIP

Inspecting a factory ZIP can report `artifact_format: "android-sparse-image"`
for `system.img` with complete ZIP entry coverage. That inventory describes
the stored partition file. Its `declared_size` is the size of the sparse
image, and the ZIP inventory has no separate `image.raw` entry for it.

Extract the ZIP to a fresh directory, then inspect the extracted member
directly to get the sparse header and expanded size. For a ZIP with
`system.img` at its root, run these commands.

```sh
rea extract-artifact ./factory.zip --output-root "$PWD/factory" --json
rea inspect-artifact ./factory/system.img --detail complete --json
```

For example, a 44-byte sparse image with one 4,096-byte FILL block has
`expanded_size: 4096`. Use that size when budgeting for `image.raw`.

## Header and chunks

Root `format_metadata` (kind `android-sparse-image`) records the header:
`major_version`, `minor_version`, `file_header_size`, `chunk_header_size`,
`block_size`, `total_blocks`, `total_chunks`, the stored `image_checksum` and
`expanded_size` (`total_blocks` times `block_size`).

Every chunk header is walked. `chunk_counts` counts RAW, FILL, DONT_CARE and
CRC32 chunks, and `covered_bytes` gives the expanded bytes RAW, FILL and
DONT_CARE chunks produce. `fill_patterns` lists the first 16 distinct FILL
patterns as hex, and `crc32_chunks` lists the file offset and stored value of
the first 16 CRC32 chunks. A limitation says when a further distinct pattern or
CRC32 chunk was counted but not listed.

A header or chunk header larger than the 28-byte and 12-byte version 1.0
structures keeps the known fields. `undecoded_file_header_bytes` and
`undecoded_chunk_header_bytes` count the extension bytes that were not decoded.
`undecoded_file_header_hex` previews the first 64 extension bytes, and a
limitation reports the omitted byte count when that extension is longer. Bytes
after the declared chunks are counted in `trailing_bytes`.

Undecoded file or chunk header bytes make coverage `unknown`. The expanded
`image.raw` remains available. If the image has no chunks, `chunk_header_size`
still records the declared width and `undecoded_chunk_header_bytes` is zero.

## Expansion

The image has one child, `image.raw`, written in chunk order:

- RAW chunks copy their stored bytes.
- FILL chunks repeat their 4-byte pattern.
- DONT_CARE chunks produce zeros. The original contents of those blocks are
  unknown, and the child records that limitation.
- CRC32 chunks produce no bytes.

`image_checksum` and the CRC32 chunk values are recorded and not verified, so
`checksums_verified` is always `false`. The expanded child is hashed and
classified like any other member: a boot image becomes `android-boot-image`,
an ext4 partition becomes [`ext4`](ext4-images.md), and an EROFS partition
becomes [`erofs`](erofs-images.md).

## Check a zero-byte expansion

A zero-byte `image.raw` can come from a complete inventory. Check
`total_blocks` and `chunk_counts` before assuming the chunk table is empty.
For example, a 28-byte header declaring zero blocks and no chunks produces
an empty file. A 44-byte image declaring zero blocks and one CRC32 chunk
also produces an empty file. In the latter case `crc32_chunks` still records
the chunk at offset 28 and its stored value.

A zero `block_size` is a separate error. Both examples use a block size of
4,096 bytes and an `expanded_size` of zero.

## When two expanded images match

Before treating matching `image.raw` hashes as evidence of identical
original blocks, check `covered_bytes.dont_care` in each root's
`format_metadata`. For example, compare two single-block images with a
4,096-byte block size. Let `fill.img` contain one FILL chunk with pattern
`00000000` and `skip.img` contain one DONT_CARE chunk.

```sh
rea compare-artifacts '{"left":{"kind":"path","path":"fill.img"},"right":{"kind":"path","path":"skip.img"}}' --json
```

Both children contain 4,096 zero bytes. The comparison counts one
unchanged child and reports only the root (`.`) as changed in `content`
and `size`. Inspecting `skip.img` shows `covered_bytes.dont_care: 4096`
and a limitation on `image.raw`. All those zeros came from expansion.
Keep the sparse inventory alongside the raw file to preserve that
distinction.

## Failures and bounded work

If the entire file is the three bytes `3a ff 26`, REA recognizes a sparse
image even though the final magic byte (`ed`) is missing. A three-byte
sample from a longer file is insufficient. For the short file,
`inspect-artifact --json` reports `unsupported_target` with
`details.failure_kind` set to `truncated` and `details.field` set to
`sparse_header`. The 28 bytes in `details.required_bytes` cover the fixed
header. Retrieve the complete image before attempting expansion.

For a `total_sz` error, check `details.failure_kind` before interpreting
`details.offset`. REA checks whether the declared chunk fits in the file
before comparing its size with the size required by the chunk type.

For example, take a 28-byte sparse header followed by one RAW chunk with
a 12-byte header and one 8-byte block. The chunk needs 20 bytes but its
`total_sz` field declares 21.

- With 20 bytes after the sparse header, `inspect-artifact --json` reports
  `truncated` at offset 28, the start of the chunk. The 20 available and
  21 required bytes include the chunk header.
- With 21 bytes after the sparse header, REA reports `malformed` at
  offset 36, the location of the inconsistent `total_sz` field.

An unknown chunk type, a zero block size, a block size that is not a
multiple of 4, or an output block count that disagrees with `total_blks`
is malformed. A chunk header cut short or a `total_chunks` whose headers
cannot fit in the file is truncated. Truncated header and chunk failures
report `details.offset`, `details.field`, `details.available_bytes` and
`details.required_bytes`.

The reader reads the 28-byte header, then only the extension `file_hdr_sz`
declares, and admits two per-call limits before any chunk is read:

| `artifact_limits` field            |                                          Default | Unit and admission                                          |
| ---------------------------------- | -----------------------------------------------: | ----------------------------------------------------------- |
| `android_sparse_image.chunk_count` |                                        1,048,576 | Declared `total_chunks`; bounds the walk and expansion plan |
| `expanded_bytes`                   | 500 times the sparse file size, at least 256 MiB | Declared `total_blks` times `blk_sz`                        |

A refusal reports the exceeded field and the required value in
`details.reader_limit`. Select at least that value for the next call; the
fields are independent, so raising `expanded_bytes` does not admit a larger
chunk table:

```sh
rea inspect-artifact ./system.img --json \
  --artifact-limits '{"android_sparse_image":{"chunk_count":2097152},"expanded_bytes":68719476736}'
```

MCP uses the same object as the `artifact_limits` argument of
`inspect_artifact` or `extract_artifact`. Expansion streams from the file and
never holds the whole partition in memory.

## Verification scope

Source and compiled CLI/MCP tests cover synthesized images with all four chunk
types, larger header sizes, listed and counted fill patterns and CRC32 chunks,
chunk sum mismatch, unknown chunk types, zero and unaligned block sizes,
truncated RAW chunks, a chunk table that cannot fit in the file, major
version 2 refusal, the expansion allowance, chunk-count refusal and retry
through the CLI and MCP, a table of 1,048,577 one-block FILL chunks admitted
after raising `chunk_count`, header reads limited to the declared size,
cancellation during expansion, a sparse image nested in a zip, and a
sparse-wrapped boot image whose child classifies as `android-boot-image`. A
public factory image is not required for these fixtures.
