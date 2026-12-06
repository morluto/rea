# Chromium resource packs

`inspect-artifact` and `extract-artifact` read a Chromium resource pack
offline: the `resources.pak`, `chrome_100_percent.pak` and `locales/*.pak`
files that ship beside Chrome, Brave, Opera and Electron or CEF apps. These
packs hold the browser's and the app's built-in WebUI pages, scripts, images
and translated strings. The file name does not matter.

The format has no magic beyond its version word, so recognition reads the
table layout that Chromium's writer (`tools/grit/grit/format/data_pack.py`)
produces: version 4 or 5, an encoding of 0, 1 or 2, zero padding in version
5, a first resource that starts exactly where the tables end, and resource
offsets that do not decrease or pass the end of the file, as far as the
leading bytes show. A pack with a bad offset later in its table is claimed
and then refused as malformed. Recognition runs after
every format with a leading signature. A pack whose tables end past the end
of the file is refused as truncated, and the refusal names the offset where
the file ends.

Microsoft Edge, Edge WebView2 and Microsoft Copilot ship version 5 packs in
a different layout, with 32-bit header counts, IDs and alias fields. Chromium
does not read that layout, and REA does not claim those files.

Nothing is decompressed, decoded or executed.

## What the root reports

Root `format_metadata` (`kind: "chromium-pak"`) holds the header as stored:

- `version`: 4 or 5. Other versions are not claimed.
- `encoding` and `encoding_name`: the text encoding byte, `binary` (0),
  `utf-8` (1) or `utf-16` (2).
- `resource_count`: entries in the resource table, not counting its end
  entry.
- `alias_count`: entries in the alias table; 0 in version 4, which has none.
- `data_end`: the offset the end entry declares, where the last resource
  ends.

## Members

Each resource is a member named by its decimal ID, such as `101` or `25184`,
holding the bytes from its table offset to the next one. A version 5 alias is
also a member named by its own ID and serves the bytes of the resource it
points at, so an alias and its resource extract to identical files.

Each member's `format_metadata` (`kind: "chromium-pak-entry"`) records:

- `resource_id`: the ID Chromium looks the entry up by.
- `resource_index`: the resource table position of the bytes it serves.
- `alias_of`: for an alias, the ID of the resource it points at; null
  otherwise.
- `compression`: `gzip`, `brotli` or `zstd` when the resource starts with a
  header Chromium's resource bundle would decompress, checked in its order,
  and null otherwise. Gzip needs a complete header: the magic, method 8, the
  fixed fields, and every optional field its flags announce. The bytes are
  left compressed.
- `declared_uncompressed_bytes`: the size in Chromium's 8-byte brotli header
  (the magic `1E 9B` and a 6-byte little-endian size); null for other codecs.

Every member, aliases included, counts toward
`artifact_limits.expanded_bytes`.

## Limitations

The pack is refused as malformed when a check Chromium's loader
(`ui/base/resource/data_pack.cc`) applies fails: an encoding other than 0, 1
or 2, a resource offset past the end of the file, offsets that decrease, or
an alias that names a resource index outside the table. A version 4 pack
that declares more resources than its 16-bit IDs can name is refused as
unsupported.

Coverage is `complete` only when nothing below applies. Otherwise coverage is
`unknown` and a limitation names the cause:

- Resource or alias IDs do not strictly increase. Chromium finds IDs by
  binary search, so it may never reach some of those entries; every entry is
  still listed.
- An ID names more than one entry, in one table or across both. Chromium
  serves one entry per ID. The entries share a member path, so
  `extract-artifact` refuses to write them together; select one of them to
  extract it.
- The first resource does not start where the tables end. A gap is outside
  every member; an overlap means the first resource holds table bytes.
- Bytes follow the offset the end entry declares. The limitation names the
  offset where they begin; they are not part of any member.

## CLI

```sh
rea inspect-artifact ./resources.pak --detail summary --json
rea extract-artifact ./resources.pak --json
```

## Reading the resources

Resource IDs are assigned at build time by grit and differ between Chromium
builds and between apps, so an ID is not a stable name for a page or string.
A member whose `compression` is null is stored as is: HTML, JavaScript, CSS,
an image, or a string in the pack's `encoding`. A gzip member is an ordinary
gzip stream. A brotli member is a raw brotli stream after its 8-byte header.

## Verification scope

Synthetic packs cover versions 4 and 5, each encoding name, aliases, gzip,
brotli and zstd headers, incomplete gzip headers, an empty resource, IDs out
of order, an ID repeated across the tables, a gap after the tables,
trailing bytes, every loader check above, truncated tables, the version 4
count bound, and the expanded-bytes allowance. The layout and codec counts
were also compared against Chromium's own `data_pack.py` reader on version 5
packs shipped with Chrome, Brave, Opera and Electron apps.
