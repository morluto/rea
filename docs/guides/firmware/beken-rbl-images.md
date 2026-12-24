# Beken RBL images

`inspect-artifact` and `extract-artifact` recognize a Beken / RT-Thread OTA
firmware container (`app.rbl`, `firmware.rbl` and similar `ltchiptool` /
RT-Thread `rt_ota_rbl_hdr` outputs) by its `RBL\0` (`52 42 4c 00`) magic at
byte offset 0, independent of the file name. A 3-byte file containing `RBL` is
also recognized so it reports `truncated` for the 96-byte header instead of
unrecognized.

REA parses the 96-byte (`0x60`) little-endian header offline, verifies the
header and payload IEEE CRC-32 checksums, and checks the 32-bit FNV-1a raw hash
on unencrypted, uncompressed payloads with no unrecognized algorithm bits. It
does not decrypt encrypted payloads, decompress compressed payloads, or execute
code.

```sh
rea inspect-artifact ./app.rbl --json
rea extract-artifact ./app.rbl --json
```

## Header fields and entries

Root `format_metadata` has kind `beken-rbl` and records the `rt_ota_rbl_hdr`
fields together with checksum and hash verification verdicts:

| Field                                    | Meaning                                                                                        |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `algo`                                   | Raw 32-bit algorithm word at offset `0x04`                                                     |
| `encryption`, `encryption_id`            | Low byte of `algo`: `0` = `none`, `1` = `xor`, `2` = `aes256`, any other value = `unknown`     |
| `compression`, `compression_id`          | Byte 1 of `algo`: `0` = `none`, `1` = `gzip`, `2` = `quicklz`, `3` = `fastlz`, else `unknown`  |
| `unknown_algo_bits`                      | Upper 16 bits of `algo` (`0` in standard headers)                                              |
| `encrypted`, `compressed`                | Whether `encryption_id !== 0` or `compression_id !== 0`                                        |
| `timestamp`                              | Raw 32-bit build timestamp (Unix epoch seconds) at offset `0x08`                               |
| `name`, `version`, `sn`                  | NUL-terminated UTF-8 strings (16, 24 and 24 bytes at offsets `0x0c`, `0x1c` and `0x34`)        |
| `size_raw`, `size_package`               | Original raw byte length (`0x54`) and stored payload byte length (`0x58`)                      |
| `header_crc32`                           | Declared (`0x5c`), computed CRC-32 over `[0x00 .. 0x5c)`, and `valid`/`invalid` status         |
| `payload_crc32`                          | Declared (`0x4c`), computed CRC-32 over stored payload `[0x60 .. 0x60 + size_package)`, status |
| `raw_hash`                               | Declared (`0x50`), computed 32-bit FNV-1a over the first `size_raw` raw bytes, and status      |
| `trailing_bytes`, `trailing_erased_only` | Bytes after `0x60 + size_package` and whether all of them equal `0xff`                         |

Inventory exposes one byte-range occurrence starting at byte offset `96`:

| Path             | When used                                                          |
| ---------------- | ------------------------------------------------------------------ |
| `payload.bin`    | Unencrypted, uncompressed payload with `unknown_algo_bits === 0`   |
| `payload.stored` | Encrypted, compressed, or payload with nonzero `unknown_algo_bits` |

On plain images where `size_raw > size_package`, parsing fails as `malformed`
at offset `0x54` (`size_raw`). When `size_package > size_raw` on a plain image
(for example block padding), `payload_crc32` covers all `size_package` stored
bytes while `raw_hash` covers the first `size_raw` bytes, and a limitation is
recorded.

## Integrity policy, encryption and raw-binary hand-off

- Under the default `fail` integrity policy, any mismatch in `header_crc32`,
  `payload_crc32`, or plain `raw_hash` fails through REA's shared container
  integrity check with `code: "artifact_integrity_mismatch"` and structured
  `details` (`algorithm: "crc32"` for CRC-32 checks or `"fnv1a-32"` for
  `raw_hash`).
- Under `record-and-continue`, mismatches mark the root occurrence
  `hash_status: "mismatched"`, emit `integrity_contradictions` on the
  inventory (and `contradictions` on `inspect_artifact`), set the matching
  `format_metadata` status to `"invalid"`, and record the mismatch in
  `limitations`. Known contradictions do not by themselves turn coverage
  `"unknown"`.
- Any nonzero `encryption_id` marks the entry `encrypted: true` with
  `hash_status: "unavailable"`, sets `raw_hash.status` to
  `"encrypted-unverified"`, keeps coverage `"unknown"`, refuses
  `extract-artifact`, and omits the `open_binary` next probe.
- Any nonzero `compression_id` exposes `payload.stored` without decompressing,
  sets `raw_hash.status` to `"compressed-unverified"`, and omits the
  `open_binary` next probe. An unknown `compression_id` leaves coverage
  `"unknown"`.
- Nonzero `unknown_algo_bits` expose `payload.stored`, set `raw_hash.status`
  to `"unverified"`, leave coverage `"unknown"`, and omit the `open_binary`
  next probe.
- Trailing `0xff` flash padding keeps coverage `"complete"` with a limitation
  when all other checks succeed. Non-erased trailing bytes set
  `trailing_erased_only: false` and leave coverage `"unknown"`.

For a plain image (`payload.bin`), extract it with `extract_artifact` and open
it with `open_binary` as `raw-binary` using the target CPU architecture and
load address.

## Verification scope

Source tests use synthetic RBL containers built from the `ltchiptool` and
`bk7231tools` `rt_ota_rbl_hdr` layout. Real device dumps and vendor OTA images
are not committed.
