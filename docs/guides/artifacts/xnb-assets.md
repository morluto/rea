# XNB content assets

`inspect-artifact` and `extract-artifact` read a compiled XNA or MonoGame
content asset (XNB) offline. The file name does not matter. Recognition needs
the bytes `XNB`, a letter or digit for the platform, and format version 4 or 5.
When the declared size differs from the file size, a stronger match for another
format, such as an ISO 9660 image, comes first.

## What the root reports

Root `format_metadata` (`kind: "xnb"`) holds:

- `platform`: the one-character target, such as `w` for Windows. MonoGame adds
  its own characters and some are reused, so REA does not name the platform.
- `format_version`, `flags` and `hi_def`.
- `compression` (`none`, `lzx` or `lz4`) and the `decompressed_bytes` a
  compressed asset declares.
- `declared_file_bytes` beside `file_bytes`.
- `type_reader_count`: how many readers the asset declares.
- `type_readers`: each .NET reader type the asset names, with its version. The
  first usually shows what the asset is, such as a texture or a sprite font.
- `shared_resource_count`.

These last three are null when the payload is compressed. When the list is
damaged or cut short, `type_readers` keeps the readers before that point, so it
is shorter than `type_reader_count`, and `shared_resource_count` is null.

The summary view uses kind `xnb-summary`. Its `type_readers` holds the leading
readers that fit 8 KiB as `items` and counts the rest in `omitted`. The complete
Evidence keeps the full list.

## Members

`payload.bin` holds the bytes after the header as stored, so a compressed
payload stays compressed. It counts toward `artifact_limits.expanded_bytes`.

## Limitations

Coverage is `unknown`, with the cause named, when:

- the payload is compressed, because REA does not decompress LZX or LZ4 here;
- the type reader list is damaged or longer than
  `artifact_limits.xnb.manifest_bytes` (default 65536);
- the declared size differs from the file size.

Textures, fonts, sounds, models and other objects are not decoded, and no type
named in the file is loaded.

## CLI

```sh
rea inspect-artifact ./sprite.xnb --detail complete --json
rea extract-artifact ./sprite.xnb --json
```

## Verification scope

Synthetic assets cover both versions, each compression flag, damaged lists and
each limitation. No game asset was used.
