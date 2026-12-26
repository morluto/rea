# GameMaker data files

`inspect-artifact` and `extract-artifact` read a GameMaker data file offline,
such as `data.win`, `game.unx`, `game.ios` or `game.droid`. The file name does
not matter. Recognition needs a `FORM` container whose first chunk is `GEN8`,
so other `FORM` files, such as AIFF audio, are not claimed. If the declared
lengths do not fit the file, or `GEN8` is too short for its facts, any other
format found in the file is used instead, such as an ext4 or ISO 9660 image.

## What the root reports

Root `format_metadata` (`kind: "gamemaker-data"`) comes from the `GEN8` chunk:

- `bytecode_version`, `debugger_disabled`, `game_id`, `version`, `window`,
  `info_flags`, `timestamp` (Unix seconds as a decimal string) and
  `steam_app_id`, as stored. `bytecode_version` has stayed at 17 across many
  releases, so it does not identify the editor version.
- `file_name`, `configuration`, `name` and `display_name`, read from the `STRG`
  chunk. A name that cannot be read, or whose pointer leads outside the string
  records, is null, with a limitation.
- `string_count`: the count at the start of `STRG`.

The license CRC and MD5 fields are not reported.

## Members

Each chunk is one member, such as `CODE.bin`, holding its bytes without the
8-byte chunk header. Its `format_metadata` (`kind: "gamemaker-data-entry"`)
records the chunk `index`, `name` and `declared_bytes`. Chunk contents are not
decoded: no GML bytecode, objects, rooms, sprites or audio. Pointers inside a
chunk are offsets in the original file, so keep that file when you analyze a
member.

A build made with the YoYo Compiler keeps its game code in the native
executable, so its `CODE` chunk can be missing or empty.

## Limits

`artifact_limits.gamemaker.chunk_count` (default 1024) bounds the chunk walk.
`artifact_limits.gamemaker.string_bytes` (default 65536) bounds each name. A
longer name is null, and its limitation states the limit and how to raise it.
Members count toward `artifact_limits.expanded_bytes`.

## Limitations

Coverage is `unknown`, with the cause named, when the file ends inside the
container or a chunk, when bytes follow the container, or when a name cannot be
read. A repeated chunk, an invalid chunk name or a cut `GEN8` chunk is refused.

## CLI

```sh
rea inspect-artifact ./data.win --detail complete --json
rea extract-artifact ./data.win --json
```

## Verification scope

Synthetic files cover the fields above, each limitation and each refusal. No
game file was used.
