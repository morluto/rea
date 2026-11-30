# Sony PSP PBP containers

`inspect-artifact` and `extract-artifact` read a Sony PSP PBP container
(`EBOOT.PBP`) offline. Recognition reads the leading 4-byte `\x00PBP` magic
(`00 50 42 50`) on files of at least 40 bytes, independent of filename. A file
carrying `\x00PBP` magic shorter than 40 bytes is refused as a truncated header.

The reader parses the 40-byte little-endian PBP header, decodes an embedded
`PARAM.SFO` (`\x00PSF`) metadata table within registered ceilings, observes the
leading 4 bytes of `DATA.PSP` to distinguish unencrypted ELF executables from
`~PSP` encrypted PRX payloads, and lists every non-empty in-bounds section as a
positional member. Nothing is decrypted or executed.

## What the root reports

Root `format_metadata` (`kind: "psp-pbp"`) holds the container header, all
eight fixed slots, the decoded `PARAM.SFO` table (when present and valid), and
the `DATA.PSP` leading-magic observation:

- `version_raw`, `version_major`, `version_minor`: the uint32 little-endian
  version field at bytes `4..7` (typically `0x00010000` for 1.0 or `0x00010001`
  for 1.1). Unknown versions are retained without refusal.
- `file_bytes`: observed carrier file size in bytes.
- `header_gap_bytes`: unattributed bytes between offset 40 and the first slot
  offset (`PARAM.SFO`). Non-zero gaps add a limitation.
- `slots`: all eight fixed slots in PBP order (`PARAM.SFO`, `ICON0.PNG`,
  `ICON1.PMF`, `PIC0.PNG`, `PIC1.PNG`, `SND0.AT3`, `DATA.PSP`, `DATA.PSAR`)
  with `slot`, `slot_index` (`0..7`), `offset`, and `length`.
- `param_sfo`: decoded `\x00PSF` header (`version_raw`, `version_major`,
  `version_minor`, `key_table_start`, `data_table_start`, `entry_count`),
  structured summary fields when present (`title`, `disc_id`, `category`,
  `app_ver`, `psp_system_ver`, `bootable`, `parental_level`), and the full list
  of decoded `entries`. `null` when `PARAM.SFO` is empty, truncated past EOF,
  or malformed.
- `data_psp_kind`: `"elf"` when `DATA.PSP` begins with `\x7fELF`,
  `"encrypted-prx"` when it begins with `~PSP`, `"empty"` when `DATA.PSP` is
  zero-length, or `"unknown"` for any other leading magic.
- `data_psp_encrypted`: `true` for `~PSP` encrypted PRX payloads, `false`
  otherwise.
- `data_psp_magic_hex`: lowercase hex of up to the first 4 bytes of `DATA.PSP`,
  or `null` when `DATA.PSP` is empty.

## Embedded PARAM.SFO decoding

When `PARAM.SFO` is non-empty and in bounds, the reader decodes its 20-byte
`\x00PSF` header and 16-byte index entries:

- `0x0204` (`utf8`): NUL-terminated UTF-8 string (trailing NUL padding trimmed).
- `0x0004` (`binary`): binary data, kept as `raw_hex` without text decoding.
- `0x0404` (`uint32`): 4-byte little-endian unsigned integer.
- Any other format code (`unknown`), a `utf8` value with invalid UTF-8 bytes,
  no NUL within its declared length, or non-zero bytes after its first NUL, or
  a non-4-byte uint32 value retains `raw_hex` and records a limitation.

A malformed `PARAM.SFO` (missing `\x00PSF` magic, truncated header, out-of-bounds
key or data table, or unterminated key) leaves `param_sfo` as `null` and adds a
limitation without discarding the rest of the PBP container's sections.

## Members

Non-empty in-bounds slots are listed under their canonical PBP slot names:

| Path        | Slot index | Holds                                          |
| ----------- | ---------- | ---------------------------------------------- |
| `PARAM.SFO` | `0`        | System parameter metadata table (`\x00PSF`)    |
| `ICON0.PNG` | `1`        | Static icon image                              |
| `ICON1.PMF` | `2`        | Animated icon video                            |
| `PIC0.PNG`  | `3`        | Overlay info image                             |
| `PIC1.PNG`  | `4`        | Background image                               |
| `SND0.AT3`  | `5`        | Background ATRAC3 audio                        |
| `DATA.PSP`  | `6`        | Executable ELF or encrypted `~PSP` PRX payload |
| `DATA.PSAR` | `7`        | Archive payload (updater or PS1/POPS data)     |

Zero-length slots are omitted from inventory while remaining recorded in root
`slots`. Each listed member carries `format_metadata` (`kind: "psp-pbp-entry"`)
with `slot`, `slot_index`, `offset`, and `length`.

When `DATA.PSP` begins with `~PSP`, the member is listed with `encrypted: true`
and its stored byte range, and opening it as plaintext is refused. Other
unencrypted members (such as `PARAM.SFO` and `ICON0.PNG`) remain extractable.

## Comparison

`compare-artifacts` / `compare_artifacts` does not treat `psp-pbp` or
`psp-pbp-entry` metadata as an independent metadata change. All header, slot,
`PARAM.SFO`, and `DATA.PSP` magic facts come from the container's own bytes,
which content comparison covers.

## Limitations and ceilings

Coverage is `complete` only when the container has no limitations. Otherwise
coverage is `unknown` and a limitation names each cause:

- Unattributed `header_gap_bytes` between offset 40 and `PARAM.SFO`.
- Any slot offset or declared section end past EOF (omitted from inventory).
- Malformed `PARAM.SFO`, unknown `PARAM.SFO` data format, invalid UTF-8 string
  bytes, or non-4-byte uint32 values.
- Encrypted `~PSP` PRX `DATA.PSP` payload (never decrypted).

A file shorter than 40 bytes is truncated. Offsets before byte 40 or
non-monotonic section offsets are malformed.

Three fixed representation allowances bound `PARAM.SFO` decoding (with no
runtime override in this release):

- "The PSP PBP PARAM.SFO byte allowance" (`psp_pbp.param_sfo_bytes`):
  `262,144` bytes (256 KiB).
- "The PSP PBP PARAM.SFO entry allowance" (`psp_pbp.param_sfo_entries`):
  `256` entries.
- "The PSP PBP PARAM.SFO decoded byte allowance"
  (`psp_pbp.param_sfo_decoded_bytes`): `524,288` bytes (512 KiB) of decoded
  keys, strings, hex (2 bytes per source byte), and uint32 values. Entries that
  repeat or overlap one key or data range count each time.

Aggregate readable section bytes are also checked against
`artifact_limits.expanded_bytes`. An encrypted `~PSP` `DATA.PSP` is never
opened, so its bytes do not count.

## CLI and PSP Allegrex hand-off

```sh
rea inspect-artifact ./EBOOT.PBP --detail summary --json
rea extract-artifact ./EBOOT.PBP --json
```

When `data_psp_kind` is `"elf"`, `DATA.PSP` is extracted byte-identically as a
standard ELF binary. Static PSP Allegrex `ET_EXEC` ELF binaries matching the
PSPSDK Allegrex ABI can then be opened directly through REA's Ghidra PSP lane;
see [PSP static ELF analysis through Ghidra](../../providers/ghidra-psp.md).

## Verification scope

Synthetic PBP containers cover header parsing, unknown PBP versions, rich
`PARAM.SFO` tables (binary, UTF-8, uint32, and unknown format codes),
unencrypted ELF `DATA.PSP` extraction, `~PSP` encrypted PRX handling,
header gaps, malformed `PARAM.SFO`, truncated headers and sections,
non-monotonic offsets, all three fixed `PARAM.SFO` ceilings, and repeated data
ranges. No commercial PSP
binaries or assets were used.
