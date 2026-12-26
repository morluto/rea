# MCUboot images

`inspect-artifact` and `extract-artifact` recognize an MCUboot firmware image
(`zephyr.signed.bin`, `app_update.bin` and similar `imgtool` outputs) by its
little-endian `0x96f3b83d` header magic at byte offset 0, independent of the
file name. Legacy MCUboot v1 images (`0x96f3b83c`) are refused explicitly.

REA parses the header and optional protected (`0x6908`) and unprotected
(`0x6907`) TLV areas offline. It checks unencrypted SHA-256, SHA-384 and
SHA-512 image digests against `header + payload + protected_tlv`; it does not
cryptographically verify signatures, export wrapped encryption keys into
metadata, decrypt or decompress payloads, or execute code.

```sh
rea inspect-artifact ./zephyr.signed.bin --json
rea extract-artifact ./zephyr.signed.bin --json
```

## Distinguish a cut header from legacy magic

If a capture ends after `3d`, `3d b8` or `3d b8 f3` at offset zero,
`inspect-artifact --json` can already report `details.format: "mcuboot"`.
Check `details.failure_kind` and `details.field` before assuming that the
complete magic was present.

For example, a three-byte file containing `3d b8 f3` reports `truncated`
for `image_header` with 3 of 32 bytes available. Adding the final magic
byte `96` changes that count to 4 of 32. The required size covers the
fixed header. A four-byte file containing `3c b8 f3 96` instead gives
`target_unavailable` because it identifies the unsupported legacy format.

## Header fields, TLVs and entries

Root `format_metadata` has kind `mcuboot` and records the 32-byte
`image_header` fields together with parsed TLV summaries:

| Field                                    | Meaning                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------- |
| `load_address`                           | `ih_load_addr` (`0` when the image does not declare a RAM load destination)                 |
| `header_size`, `image_size`              | `ih_hdr_size` (`>= 32`) and `ih_img_size` payload byte length                               |
| `protected_tlv_size`                     | `ih_protect_tlv_size` (`0` when no `0x6908` protected TLV area is present)                  |
| `unprotected_tlv_size`                   | `it_tlv_tot` of the `0x6907` unprotected TLV area, or `null` when absent                    |
| `flags`, `flag_names`, `unknown_flags`   | Raw `ih_flags` bitmask, decoded MCUboot flag names, and any unrecognized bits               |
| `version`                                | `major`, `minor`, `revision`, `build_num` and `major.minor.revision+build_num` text         |
| `security_counter`                       | First `SEC_CNT` (`0x50`) value in file order, or `null` if absent                           |
| `dependencies`                           | Protected and unprotected `DEPENDENCY` (`0x40`) records                                     |
| `digests`, `signatures`                  | Declared `SHA256`/`SHA384`/`SHA512` check verdicts and `unverified` signature TLV summaries |
| `encrypted`, `encryption_tlvs`           | Whether header flags or `ENC_*` (`0x30..0x34`) TLVs declare payload encryption              |
| `compressed`                             | Whether `ih_flags` sets an LZMA1, LZMA2 or ARM Thumb compression flag                       |
| `tlv_records`, `omitted_tlv_records`     | First 128 TLV record headers (`area`, `index`, `type`, `type_name`, `offset`, `length`)     |
| `trailing_bytes`, `trailing_erased_only` | Bytes following the last TLV block and whether all of them equal `0xff`                     |

Inventory exposes up to three byte-range occurrences:

| Path                | Bytes                                                         |
| ------------------- | ------------------------------------------------------------- |
| `payload.bin`       | `[ih_hdr_size .. ih_hdr_size + ih_img_size)`                  |
| `protected-tlv.bin` | Optional `0x6908` protected TLV block following `payload.bin` |
| `tlv.bin`           | Optional `0x6907` unprotected TLV block                       |

### Locate a TLV value after extraction

Use `area` together with `index` to identify a record. Each area starts
at index 0. The record's `offset` points to its four-byte header in the
original image. Its `length` counts only the value bytes.

For example, a 32-byte image header and an eight-byte payload followed by
two 12-byte TLV areas give these locations for their first records.

| Member              | `source_location.offset` | Record `offset` | Value offset in member |
| ------------------- | ------------------------ | --------------- | ---------------------- |
| `protected-tlv.bin` | 40                       | 44              | 8                      |
| `tlv.bin`           | 52                       | 56              | 8                      |

Subtract the member's `source_location.offset` from the record offset,
then add four. For a protected `sec-cnt` record with `length: 4` and
value 7, bytes 8 through 11 of `protected-tlv.bin` are `07 00 00 00`.

If both records in the table are `sec-cnt` and the second has value 42,
`security_counter` still reports 7. Coverage can be `complete` even when
the values differ. Check the `area` of each record and read the value
bytes in both members before comparing counters across images. An image
with only an unprotected counter can also report 7.

### Find a record beyond the inline list

Check `omitted_tlv_records` before using `tlv_records` to decide whether a
type is absent. Even with complete inventory coverage, the list stops at
128 headers. The reader can still report fields from later records.

For example, an unprotected block with 128 one-byte values followed by a
four-byte `SEC_CNT` value of 7 gives `security_counter: 7` and
`omitted_tlv_records: 1`. No `sec-cnt` row appears in the list. Extract
`tlv.bin` to inspect the full block. In this example the last record
starts at offset 644 in that file, after the four-byte block header and
128 records of five bytes each.

### A cut unprotected TLV header

After the payload and any protected TLVs, a lone `07` byte counts as
trailing data. Once REA sees both bytes of the unprotected magic
(`07 69`), it expects the two-byte length that completes `image_tlv_info`.
If either length byte is missing, inspection fails as `truncated`.

The reported offset identifies the start of the TLV header. The byte
counts are measured from the start of the file. For example, if the magic
starts at offset 40 and the file ends immediately after it, 42 bytes are
available and 44 are required to finish the header. Obtain the complete
image before retrying. The length field determines how many more bytes
the TLV area needs.

## Digest checks, encryption and raw-binary hand-off

For images that do not declare encryption, REA streams `[0 .. ih_hdr_size + ih_img_size)` plus any
protected TLV bytes through each declared digest algorithm (`sha256`, `sha384`,
`sha512`). Under the default `fail` integrity policy, a digest mismatch fails
inspection and extraction with `reason: "integrity"`. Under
`record-and-continue`, `digests[].status` is `"invalid"`, the mismatch is
recorded in `limitations`, and inventory coverage becomes `unknown`.

Signature TLVs (`rsa2048-pss`, `ecdsa224`, `ecdsa-sig`, `rsa3072-pss`,
`ed25519`) pair with an immediately preceding `keyhash` (`0x01`) record when
present and always report `status: "unverified"`. A `sig-pure` (`0x25`) record
is a one-byte flag marking a signature computed over the image instead of its
digest; it is listed in `tlv_records`, not in `signatures`.

Each signature's `keyhash` field holds the paired record's public key digest
in hex, or `null` without one. `imgtool` computes that digest with the image
digest algorithm, so the record holds 32, 48 or 64 bytes: SHA-384 for an ECDSA
P-384 key and SHA-512 under `--sha 512`. A `keyhash` record of any other length
is malformed.

When `ih_flags` sets `encrypted-aes128` or `encrypted-aes256`, or when either
TLV area carries an `enc-rsa2048`, `enc-kw`, `enc-ec256`, `enc-x25519`, or
`enc-x25519-sha512` record:

- Root `encrypted` is `true`, and `encryption_tlvs` names the tag kinds without
  copying wrapped key bytes into metadata.
- `digests[].status` is `"encrypted-unverified"` (`computed: null`), because
  MCUboot hashes plaintext while `payload.bin` in an encrypted image holds
  ciphertext.
- `payload.bin` is marked `encrypted: true` with `hash_status: "unavailable"`,
  refuses `extract-artifact`, and does not emit an `open_binary` next probe.

An image can declare encryption and still store plaintext.
`imgtool sign --encrypt KEY --clear` writes such an image, and upstream MCUboot
leaves one in the primary slot after an encrypted update. When
`encrypted-aes128` is set without `encrypted-aes256`, REA compares the declared
digests with the stored bytes. If all of them match, `payload.bin` is a normal member with
`encrypted: false`, the digests are `"valid"`, and a limitation notes the
declared encryption. A damaged plaintext payload does not match, so it is
reported as encrypted.

REA does not make this comparison when `encrypted-aes256` is set. STM32 builds
of MCUboot use the same bit for OTFDEC images, whose digest covers ciphertext.

Compressed flags (`compressed-lzma1`, `compressed-lzma2`,
`compressed-arm-thumb`) leave `payload.bin` stored as compressed bytes with an
explicit limitation. Trailing `0xff` flash padding keeps inventory coverage
`complete` with a limitation naming the byte count when the payload is stored
unencrypted and every declared digest is valid. An encrypted payload, or an
invalid digest recorded under `record-and-continue`, leaves coverage `unknown`
even when all trailing bytes are `0xff`; `trailing_erased_only` still reports
only whether those bytes equal `0xff`. Non-erased trailing bytes
(such as an MCUboot swap status trailer) set `trailing_erased_only: false` and
leave coverage `unknown`.

Bytes from offset 32 up to `ih_hdr_size` are header padding. `imgtool
--pad-header` fills them with the erased value, `0xff` by default. Without that
option, `imgtool` requires zeros there. Padding that is entirely `0x00` or
`0xff` is not reported. Anything else, including a fill from another
`--erased-val`, adds a limitation with the offset of the first byte that breaks
the fill and leaves coverage `unknown`.

For a payload stored unencrypted and uncompressed, extract `payload.bin` and pass it to
`open_binary` with `format: "raw-binary"` and the target CPU architecture.
Because `payload.bin` begins after the `ih_hdr_size`-byte MCUboot header, pass
the slot's post-header load address (or `load_address` when nonzero); for
Cortex-M images, supply both `architecture_variant` and `base_address` (plus
`vector_table_address` when the vector table is aligned after the header).

## Verification scope

Source tests cover `0x96f3b83d` recognition and `0x96f3b83c` v1 refusal, header
flag and version decoding, protected and unprotected TLV parsing (`sha256`,
`sha384`, `sha512`, `keyhash` + signature pairing, `dependency`, `sec-cnt`,
`enc-kw` key-byte omission, and 128-record inline bounding), `fail` versus
`record-and-continue` digest mismatches, encrypted payload extraction refusal,
plaintext payloads in images that declare encryption,
header padding fills, `0xff` padding versus non-erased swap trailers, and truncated or malformed
headers and TLV blocks. Tests use synthetic images.
