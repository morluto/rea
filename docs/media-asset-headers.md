# Media asset headers: Ogg Opus, RIFF/XMA2, Bink 2 and Vulkan pipeline cache

`inspect-artifact` and `extract-artifact` read the declared headers of four
media and GPU-cache containers without decoding their payloads. Each one is
inventoried as a container. Its root `format_metadata` holds the header
facts, and each declared byte region is a member that can be hashed,
classified and extracted. Audio frames, video frames and vendor-private
pipeline-cache bodies stay opaque.

Detection uses the following signatures for complete headers.

| Format                  | Signature                                                  | Specification                                |
| ----------------------- | ---------------------------------------------------------- | -------------------------------------------- |
| `ogg-opus`              | `OggS` page whose first packet starts with `OpusHead`      | RFC 7845 Opus in Ogg                         |
| `riff-xma2`             | `RIFF`…`WAVE` with `fmt ` tag `0x166` (`WAVE_FORMAT_XMA2`) | RIFF WAVE plus XMA2WAVEFORMATEX              |
| `bink2`                 | `KB2` with revision `a`–`z` when present                   | Bink 2 leading header and frame-offset table |
| `vulkan-pipeline-cache` | `headerSize` 32 and `VK_PIPELINE_CACHE_HEADER_VERSION_ONE` | Vulkan pipeline cache VersionOne header      |

A short Ogg capture can select the Opus reader before the codec is known.
For example, on a file containing only `OggS`, `inspect-artifact --json`
reports `details.format: "ogg-opus"` and `failure_kind: "truncated"` with
4 of 27 page header bytes available. Recover the first packet before
identifying the stream as Opus.

The available packet bytes matter too. Consider a version-zero page with
one segment of length 8. If the file ends after the first two packet bytes
`Op`, REA reports a truncated page (30 of 36 bytes). Change those bytes
to `Oq` and the same-length capture gives `file_format_rejected` because
the partial identifier no longer matches `OpusHead`.

Without a matching filename, the shortest recognized prefix ends at the RIFF
format tag (22 bytes) or the Bink 2 magic (3 bytes). Vulkan recognition reads
the size and version
words (8 bytes). A file of exactly 7 bytes that matches the first 7 bytes of
the VersionOne signature is recognized as a truncated Vulkan pipeline cache
with 7 available bytes and 32 required bytes. Longer files need both
signature words for recognition.
Inspection reports a file cut off after its signature as truncated with its
available and required byte counts. A Bink 2 file containing only `KB2`, for
example, needs 44 bytes for its fixed header.

The filename can affect the diagnosis of a short RIFF header. With an `.xma`
or `.xma2` name, a bare four-byte `RIFF` prefix is already selected as
`riff-xma2`, and `inspect-artifact --json` reports `truncated` at offset 0
with 4 of the 12 header bytes available. Without that filename the same four
bytes are not selected as `riff-xma2`. For example, suppose a WAVE file ends at 16 bytes
just after the first `fmt ` chunk ID,
with the declared form extending past the file. When selected as `.xma` or
`.xma2`, `inspect-artifact --json` reports `truncated` at offset 12 with
4 of the 8 chunk header bytes available. The same bytes selected as `.wav`
give `target_unavailable` with `details.constraint: "file_format_rejected"`.
The format tag is still missing in either case. Recover the rest of the
header before identifying the codec.

## What each format reports

- **Ogg Opus**: OpusHead versions 0–15 share the compatible major version
  defined by [RFC 7845 section 5.1](https://www.rfc-editor.org/rfc/rfc7845.html#section-5.1);
  versions 16 and above are refused. The reader reports stream serials and page sequences for the examined
  identification and comment pages; OpusHead channel count, pre-skip, input
  sample rate, output gain and mapping family. For families 1, 2 and 255,
  `channel_mapping_table` contains the declared stream count, coupled
  stream count and one index per output channel, in file order. Repeated
  indices and the silence value 255 are preserved. Family 0 has no stored
  table. Family 3 uses a demixing matrix and is not interpreted as an
  index map. A short indexed table is reported as a malformed OpusHead
  even when another packet follows it on the same page. The reader also
  reports the OpusTags vendor when the
  comment packet is complete and the vendor string fits the fixed 4096-byte
  root-fact bound. Longer vendor strings still receive a UTF-8 check across
  page boundaries, with their bytes available in the page regions.
  Regions are each examined page and, after a finished
  comment packet, `audio.bin` for the remaining bytes. OpusTags continuation
  pages must carry the continued-packet flag and the next sequence number in
  the Opus stream. A break preserves the pages already examined, reports
  unknown coverage, and leaves later bytes unclassified. Pages of other
  logical streams between the Opus header pages are listed and named in a
  limitation; OpusTags is read only from the OpusHead stream's serial, as
  opusfile does. Header fields are read only inside their own packet,
  as the page's lacing table delimits it, never from a later packet on the
  same page. REA checks the UTF-8 of each OpusTags user comment across page
  boundaries and reports the first invalid comment by number, starting at 1.
  Bytes after the declared comments are excluded from that check.
  A vendor that is not UTF-8, an OpusHead page without the
  beginning-of-stream flag or carrying another packet, and a page that ends
  OpusTags and starts another packet are reported as limitations. Each
  examined page's RFC 3533 CRC32 is verified; a mismatch is named in a
  limitation with unknown coverage while the page regions and header facts
  stay listed. The opaque `audio.bin` tail is not CRC-checked.
- **RIFF/XMA2**: the RIFF declared size, each chunk id/offset/length inside
  the form, and the `fmt ` tag 0x166 fields (channels, rate, block align,
  bits). REA follows top-level chunk boundaries and padding to find the first
  `fmt ` chunk before audio data. Its format tag must fit in the recognition
  prefix and the declared form. Leading chunks such as `JUNK` and `LIST`
  keep their positions in the inventory. REA reports additional `fmt ` chunks
  and interprets only the first. `fmt_extra_bytes` (cbSize) is
  null when the fmt chunk is too short to hold it. When the fmt holds the
  52-byte XMA2WAVEFORMATEX, the root also reports stream count,
  channel mask, samples encoded, block and loop fields. Chunk headers and
  the fmt fields are read by position; opaque chunk payloads are not loaded
  during inventory. The walk stays inside the RIFF form end. See [RIFF chunk extraction](#riff-chunk-extraction)
  for the mapping from chunk IDs to extracted files.
- **Bink 2**: the header words at the offsets FFmpeg's Bink demuxer reads:
  revision (and printable revision character), frame count, largest frame
  size, width, height, frame-rate numerator and denominator, video flags,
  audio track count, and each audio track's max decoded size, sample rate,
  raw flags and ID. Revisions `i`, `j` and `k` carry one more header word
  before the track tables. Regions are `frame-offsets.bin` and, when present,
  opaque `frames.bin`. For a revision FFmpeg does not read, or for video flags
  `0x4` or `0x10000`, after which vgmstream reads further header words that
  FFmpeg does not, the tables are not located: their offset is null and
  coverage is unknown. More than 256 audio tracks refuses as malformed, as in
  both demuxers. Coverage is unknown if the frame count, width, height,
  frame-rate numerator or denominator is zero, or if the largest frame
  exceeds the declared file size. When the frame-offset table fits within
  that size, the largest frame must also fit in the declared bytes after
  the table. Trailing bytes outside the declared file do not count. The
  reader retains the header values and any frame regions it can locate.
- **Vulkan pipeline cache**: VersionOne `headerSize`, `headerVersion`,
  `vendorID`, `deviceID` and `pipelineCacheUUID`. A cache that ends at the
  32-byte header lists only `header.bin`. In that case `opaque_bytes` is 0,
  `extent_check` is `consistent` and inventory coverage is complete.
  `opaque.bin` appears only when bytes follow the header, starting at
  `opaque_offset` 32.

## Distinguish an empty Bink 2 track list from an unread table

Check `audio_track_count` alongside `audio_tracks`. The count comes from
the fixed header, so it can remain available even when the reader cannot
locate the track table.

For example, these revision `j` files each declare two frames and have
a file length that agrees with the header. All three report
`extent_check: "consistent"`.

| Video flags | `audio_track_count` | `audio_tracks` | `frame_offset_table_offset` |
| ----------- | ------------------- | -------------- | --------------------------- |
| `0x10`      | 0                   | `[]`           | 48                          |
| `0x10`      | 1                   | One track      | 60                          |
| `0x4`       | 1                   | `null`         | `null`                      |

The first two files expose a 12-byte `frame-offsets.bin`. In the last
case the inventory contains only the root and coverage is `unknown`.
Read the limitation before trying to locate frames. Reusing offset 60
would assume a header layout the reader could not establish.

## RIFF chunk extraction

For an extractable chunk, its zero-based index in `chunks[]` gives the
number in its filename. If the declared payload extends beyond the file
or the RIFF form, its row stays in `chunks[]` and has no extracted file.
REA strips trailing spaces from the FourCC for the filename suffix only.
It uses the remaining one to four ASCII letters or digits as written and
falls back to `bin` for any other result. The original ID stays in
`chunks[].id`. For example, a first chunk with ID `fmt ` becomes
`chunks/0.fmt`, and a second chunk with ID `J-NK` becomes `chunks/1.bin`.

To compare a member with the original file, read `length` bytes starting
at `offset`. The offset already points past the eight-byte chunk header.
For a three-byte chunk at offset 80, the extracted file contains bytes
80 through 82. Byte 83 pads the chunk, and the next chunk's payload
starts at offset 92.

## Declared extents that disagree

`extent_check` is `consistent`, `truncated` or `trailing-bytes`. A
disagreement is reported as a fact, not a refusal:

- A truncated Ogg page after OpusHead keeps the pages already read and
  reports unknown coverage. A file that ends after OpusHead, before the
  OpusTags packet RFC 7845 requires, is `truncated` with unknown coverage. A first page whose declared payload runs past
  EOF refuses with a truncated-input failure, not malformed.
- An OpusTags packet that ends before its vendor length, vendor string,
  comment count, a comment length or a comment is `truncated` with unknown
  coverage. The pages already read stay listed, and later bytes are not
  listed as `audio.bin`.
- An odd-sized final RIFF chunk with a complete payload and a missing pad
  byte remains extractable, with a limitation. A partial trailing chunk
  header inside the form makes coverage unknown. Bytes after the RIFF end
  are trailing data. See [RIFF chunk extraction](#riff-chunk-extraction)
  for the treatment of incomplete payloads.
- A RIFF `fmt ` chunk whose `cbSize` extends past its own body has a
  truncated extent and unknown coverage. Verified fields and in-bounds
  chunks remain available.
- For a single XMA2 `fmt ` and `data` chunk with nonzero `block_count`
  and `bytes_per_block`, the declared data length must fit that many
  [XMA2 blocks](https://docs.xbox.com/reference/audio/xma2defs/structs/xma2waveformatex).
  Only the final block can be shorter. For example, two 4096-byte blocks
  can occupy 6144 bytes, but 4096 bytes leave no room for the second block.
- A single `seek` chunk must hold one four-byte entry per declared XMA2
  block when there is one `fmt ` chunk and `block_count` is nonzero.
  The reader checks the length excluding RIFF padding. It does not require
  a seek table or interpret the entries. Either a data or a seek length
  mismatch makes coverage unknown even when the RIFF extent is consistent.
  Both length checks require complete RIFF framing. A file cut between
  chunks can hide another `data` or `seek` chunk. In-bounds chunks remain
  available for extraction.
- A Bink frame-offset table that ends past the file is not listed. A region
  is never clipped.

Coverage is `complete` only when `extent_check` is `consistent` and every
declared header region was examined.

## Limits

RFC 3533 does not bound the pages that carry the Opus header packets, and
RIFF does not bound its chunk count, so the regions one container lists are
admitted against `artifact_limits.media_asset.region_count` (default
100,000). The Ogg page walk, the RIFF chunk walk and the final region list
(including `audio.bin` and the fixed Bink and Vulkan regions) all count
against it. Past it, inspection refuses with `details.reader_limit`; its
`parameter` names `artifact_limits.media_asset.region_count`. Raise it on the
next call:

```json
{ "artifact_limits": { "media_asset": { "region_count": 200000 } } }
```

The OpusTags vendor is delivered inline as the root `vendor` fact only up to
4096 bytes. That is a delivery bound, not an admission: a longer vendor is
omitted from the root with a limitation, and its bytes stay in the extractable
comment pages. Bink frame counts are not capped: the frame-offset table is a
declared byte range and is never loaded during inventory.

## CLI

```sh
rea inspect-artifact sample.opus --detail summary --evidence_output opus-evidence.json --json
rea extract-artifact voice.xma --json
```

## Verification scope

Synthetic fixtures cover each format's header facts, regions, truncation,
spanned OpusTags, interleaved Ogg streams, RIFF trailing bytes and omitted
pad bytes, Bink audio track tables and revisions, and a malformed Vulkan
`headerSize`. A Bink header written at absolute offsets checks the field
positions independently of the fixture builder. No real encoder output was
inspected. Sources: RFC 3533, RFC 7845 and opusfile for Ogg Opus; FFmpeg
`libavformat/wavdec.c` and `riffdec.c` and the public xma2defs.h layout for
RIFF/XMA2; FFmpeg `libavformat/bink.c` and vgmstream `src/meta/bik.c` for
Bink 2; the Vulkan specification's `VkPipelineCacheHeaderVersionOne`.
