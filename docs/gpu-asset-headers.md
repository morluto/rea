# GPU asset headers: DDS, GLB, KTX and KTX2

`inspect-artifact` and `extract-artifact` read the declared headers of four
GPU asset containers without decoding them. Each one is inventoried as a
container. Its root `format_metadata` holds the header facts, and each
declared byte region is a member that can be hashed, classified and
extracted. Texture, mesh and image payloads are never decoded,
decompressed or transcoded.

Detection reads the bytes, so the file name does not matter:

| Format | Signature                                  | Specification                                           |
| ------ | ------------------------------------------ | ------------------------------------------------------- |
| `dds`  | `DDS ` then a DDS_HEADER whose size is 124 | Microsoft DDS_HEADER, DDS_PIXELFORMAT, DDS_HEADER_DXT10 |
| `glb`  | `glTF`, container version 2                | glTF 2.0 "Binary glTF Layout"                           |
| `ktx`  | `«KTX 11»` identifier                      | Khronos KTX 1.1                                         |
| `ktx2` | `«KTX 20»` identifier                      | Khronos KTX 2.0                                         |

## What each format reports

- **DDS**: flags, width, height, depth, pitch, mip count, pixel-format flags,
  FourCC, RGB bit count and caps. When the FourCC is `DX10`, the root also
  reports the DXGI format number and name, the resource dimension, misc flags
  and the array size. The payload after the header is one region,
  `payload.bin`. For block-compressed formats (BC1–BC7, DXT1–DXT5, ATI1/ATI2),
  DXGI formats with a fixed number of bytes per texel, legacy uncompressed
  formats, `R1_UNORM`, packed RGB pairs (`R8G8_B8G8`, `G8R8_G8B8`, and
  their legacy FourCCs `RGBG` and `GRGB`), and packed 4:2:2 YUV formats,
  `expected_payload_bytes` is derived from the dimensions, mips, cube faces,
  array layers and volume depth. Each mip row rounds up to a whole
  byte for `R1_UNORM` or a whole pixel pair for packed RGB and 4:2:2 YUV.
  For 4:4:4 YUV, DXGI `AYUV` and `Y410` use four bytes per pixel and `Y416`
  uses eight. Packed RGB,
  legacy `UYVY` and `YUY2`, and DXGI `YUY2` use four bytes per pair.
  DXGI `Y210` and `Y216` use eight.
  For planar 4:2:0 video, REA checks single-level 2D textures and arrays
  with positive even dimensions. Each layer has one Y row per image row
  and half as many UV rows at the same pitch. A tight row uses one byte
  per pixel of width for `NV12` and two for `P010` and `P016`.
  The size stays null for unsupported layouts and declared padded rows.
  Legacy signed FourCCs `BC4S` and `BC5S` use 8 and 16 bytes per
  4×4 block, respectively. Files written for Direct3D 9 can store a D3DFORMAT
  number in the FourCC field instead of four letters, so an HDR texture in
  `D3DFMT_A16B16G16R16F` has the FourCC value 113, and `four_cc` reports it as
  `q` followed by three NUL characters. REA derives the size for legacy
  numbers 116 and 117. Numbers 36 and 110–115 can refer to a Direct3D 9 or
  DXGI format, so the exact size stays null and coverage is `unknown`.
  The raw FourCC and stored bytes remain available.
  A DX10 volume texture must declare `arraySize` 1. For any other value,
  the reader keeps the header and payload, leaves `expected_payload_bytes`
  null and reports `unknown` coverage.
- **GLB**: version, declared length and the chunk table. The `asset.version`
  and `asset.generator` fields come from the JSON chunk, along with the
  length of every top-level array (`counts`, for example `meshes` or
  `accessors`) and `extensionsUsed`. Regions are the JSON chunk, the BIN
  chunk and each image stored in the BIN chunk through a `bufferView`, named
  by its `mimeType` (`images/<n>.png`). An embedded image therefore gets its
  own content hash. The image must fit within both `buffers[0].byteLength`
  and the BIN chunk. Alignment padding remains in the raw chunk region.
  GLB 2 requires one JSON chunk first and permits one BIN chunk second.
  A second JSON chunk or a BIN chunk in any other position makes coverage
  `unknown`. The inventory reports the first misplaced chunk, lists readable
  regions and keeps using the first JSON and first BIN for image lookup.
  Extension chunks after the standard chunks are allowed.
  If `buffers[0]` declares a byte length and omits `uri`, GLB 2 permits up to
  three extra BIN bytes for alignment. A missing, short or excessively padded
  BIN chunk makes coverage `unknown` even for models without images.
  The inventory still lists readable chunks and images that fit.
  When an image declares both `uri` and `bufferView`, its source is ambiguous.
  Coverage becomes `unknown`. The reader skips that image without counting it
  as external and preserves the indices of other images.
  `external_images` counts references to non-`data:` URIs, including images
  that name a buffer with an external URI. A `data:` URI stays inline in the
  JSON chunk. Neither kind of URI creates a separate region in the file.
  An image view must have a positive length and fit within its buffer's
  declared byte length, even when the buffer has a URI. An invalid range
  makes coverage `unknown` and leaves the external reference count intact.
  REA checks the declaration without opening the URI or decoding inline data.
  Coverage is also `unknown` for a missing buffer or a buffer
  with a non-string `uri`, such as `null`. Only a buffer that omits `uri` can
  supply embedded image bytes from the BIN chunk.
- **KTX 1.1**: endianness, the GL type and format fields, dimensions, array
  elements, faces, mip levels and key/value byte count. Regions are the
  key/value data and one region per mip level. The level region holds the
  bytes after that level's `imageSize` field, which is six padded faces for
  a non-array cube map. The ten `GL_PALETTE*` formats from
  `OES_compressed_paletted_texture` store their entire mip chain in one
  `imageSize` block, as specified by [KTX 1.0](https://registry.khronos.org/KTX/specs/1.0/ktxspec.v1.html).
  For these formats, `mip_levels` preserves the declared count,
  `levels_read` counts the single stored block, and `levels/0.bin` holds
  the palette and every mip's indices together.
- **KTX2**: `vkFormat`, type size, dimensions, layer, face and level counts,
  and the supercompression scheme (`none`, `BasisLZ`, `Zstandard`, `ZLIB`).
  The root also reports the DFD, KVD and SGD extents and the level index
  (offset, length and uncompressed length per level). Each non-empty extent
  and each level within the file is a region. A level index entry can
  survive even when its region is omitted.

## Declared extents that disagree

`extent_check` is `consistent`, `truncated` or `trailing-bytes`. A
disagreement is reported as a fact, not a refusal:

- A DDS that ends at its payload offset reports `truncated` even when
  its expected size is unknown. There is no `payload.bin` in this case.
  When bytes follow the header, extraction keeps them all, including
  any bytes beyond `expected_payload_bytes`.
- A GLB, KTX or KTX2 region that ends past the file is not listed. A region
  is never clipped. A limitation names the region and the file end.
- Bytes after every declared region are counted in a limitation.
- KTX and KTX2 require a nonzero width. A one-dimensional texture has
  zero height and depth. A nonzero depth requires a nonzero height.
  Textures declare one face or six square cubemap faces with zero
  pixel depth. Paletted KTX 1.1 textures allow only one face.
  The largest dimension limits the number of mip levels. For example,
  a 300×160 texture can have at most nine levels, including the base.
  Extra array layers and cube faces do not increase this limit.
  Conflicting declarations make coverage `unknown`. The reader preserves
  the header fields and readable level bytes. The byte extent can still
  be consistent.
- KTX 1.1 pads each mip level to a four-byte boundary with zeros. Nonzero
  padding bytes are counted in a limitation with the first offset, and make
  coverage `unknown`. The level region still ends at its stored size.
- KTX2 textures with a known block-compressed Vulkan format, BasisLZ or
  UASTC require nonzero pixel height and level count. REA recognizes
  UASTC by `VK_FORMAT_UNDEFINED` and color model 166 in the Khronos basic
  descriptor, including under Zstandard. A 3D ASTC block also requires
  nonzero pixel depth. The reader still exposes the base level when the
  count is zero.
- KTX2 levels without supercompression must declare equal stored and
  uncompressed lengths. BasisLZ levels must declare an uncompressed length
  of zero. A mismatch makes coverage `unknown`. The reader keeps both
  lengths and lists the stored bytes when they fit in the file.
- KTX2 bytes inside the declared extent that belong to no declared region,
  and declared regions that overlap the header, level index or each other,
  are named in a limitation and make coverage `unknown`. The reader
  accounts for zero-filled padding before the SGD and before uncompressed
  levels with known format alignment. For `VK_FORMAT_UNDEFINED` levels,
  such as UASTC, the texel block size comes from `bytesPlane0` when the DFD
  declares a complete Khronos basic descriptor of a supported version.
  Declared regions that fit within the file still list.

For example, consider a 212-byte KTX2 file whose DFD ends at offset 148.
Set the only level's stored length to zero. With an offset of 148,
`levels/0.bin` is present with `declared_size: 0` and the remaining 64
bytes give `extent_check: "trailing-bytes"`. Move that offset to 216 and
`levels[0]` still records the zero length, but the member disappears and
`extent_check` becomes `truncated`. Check the member list before selecting
a level for extraction.

Coverage is `complete` only when `extent_check` is `consistent` and none of
the limitations above makes it `unknown`.

For example, a 4×4 BC7 texture with a DX10 header, one layer and one
mip needs one 16-byte block at offset 148. Check `payload_bytes` before
selecting the region for extraction.

| File length | `payload_bytes` | `extent_check`   | Extracted `payload.bin` |
| ----------- | --------------- | ---------------- | ----------------------- |
| 148         | 0               | `truncated`      | Absent                  |
| 163         | 15              | `truncated`      | 15 bytes                |
| 164         | 16              | `consistent`     | 16 bytes                |
| 165         | 17              | `trailing-bytes` | 17 bytes                |

The last file still reports `expected_payload_bytes: 16`. Its extra
byte stays inside the extracted file.

A short KTX header stops inspection before `extent_check` is available.
Even a file of 6 to 11 bytes identifies KTX or KTX2 if every byte matches
the start of the corresponding 12-byte identifier. The sixth byte
distinguishes the versions. `inspect-artifact --json` returns
`unsupported_target` with `details.failure_kind` set to `truncated` and
`details.offset` set to 0. Compare `details.available_bytes` with
`details.required_bytes` (64 for KTX, 80 for KTX2) before retrieving a
complete copy.

A file of 1 to 3 bytes that matches the start of the four-byte `DDS `
signature is recognized as `dds`. `inspect-artifact --json` returns
`unsupported_target` with `details.failure_kind` set to `truncated`,
`details.offset` set to 4, and `details.available_bytes` and
`details.required_bytes` set to the file length and 128. The same prefix
in a longer file is not recognized as DDS.

A file of 1 to 3 bytes that matches the start of the four-byte `glTF`
signature is recognized as `glb`. `inspect-artifact --json` returns
`unsupported_target` with `details.failure_kind` set to `truncated`,
`details.offset` set to 0, and `details.available_bytes` and
`details.required_bytes` set to the file length and 12. The same prefix
in a longer file is not recognized as GLB. A file with the complete
four-byte signature and either no version field or version 2 is also
recognized; a header of 4 to 11 bytes is reported as truncated with the
same offset and required length.

A structurally invalid header returns `unsupported_target` with
`details.failure_kind` set to `malformed` and the format and offset in
`details`. Examples are a DDS_PIXELFORMAT
whose size is not 32, a GLB whose first chunk is not JSON or whose chunk
length is not 4-byte aligned, a KTX endianness marker that is neither byte
order, and a KTX or KTX2 level count above 32.

For example, a count of 33 fails at offset 56 in KTX and offset 40 in KTX2.
DDS retains `mip_map_count: 33` and leaves `expected_payload_bytes` null.
A 256×256 BC7 DDS with that count and 65,536 stored payload bytes can
report `extent_check: "consistent"` and complete coverage. Check whether
the expected size was derived before concluding that all mips fit.

The GLB JSON chunk is parsed for counts
only up to 16 MiB. A larger or invalid JSON chunk stays a region, and
`json_status` says why no counts were read.

## CLI

```sh
rea inspect-artifact Duck.glb --detail summary --evidence_output duck-evidence.json --json
rea extract-artifact texture.ktx2 --json
```

## Verification scope

Synthetic fixtures built from the specifications cover each format's header
facts, regions, a truncated case and a malformed case. Public files checked,
all `consistent`:

- KhronosGroup/glTF-Sample-Assets `Duck.glb`: two chunks and one 16,302-byte PNG image.
- KhronosGroup/KTX-Software `bc3_unorm_array_7.ktx`: seven 256x256 BC3 layers in 458,752 bytes.
- `kodim23.ktx2`: BasisLZ, with DFD, KVD, SGD and one level.
- ImHex-Patterns `dds.hexpat.dds`: DXT1 64x64, 2,048 payload bytes.

Ogg Opus, RIFF/XMA2, Bink 2 and Vulkan pipeline caches are covered by the
[media asset headers](media-asset-headers.md) guide.
