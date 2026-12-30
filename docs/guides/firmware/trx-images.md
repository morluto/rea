# Broadcom TRX firmware images

`inspect-artifact` and `extract-artifact` recognize a Broadcom TRX firmware
image (router firmware for Asus, Netgear, Linksys and OpenWrt `bcm47xx`
builds, often named `*.trx`) by its little-endian `"HDR0"` magic at byte
offset 0 together with a header version of 1 or 2, independent of the file
name. Four ASCII bytes alone are not claimed. When the header's length or
offsets do not fit the file, a later format that matches, such as an ISO 9660
image, takes precedence.

REA reads the header offline, checks its CRC-32 and exposes each partition as
its stored bytes. It does not decompress the LZMA loader or kernel, mount the
root filesystem, or execute anything.

```sh
rea inspect-artifact ./firmware.trx --json
rea extract-artifact ./firmware.trx --json
```

## Header fields and entries

Every header field is little-endian:

| Offset | Field          | Meaning                                                   |
| ------ | -------------- | --------------------------------------------------------- |
| 0      | `magic`        | `"HDR0"` (`0x30524448`)                                   |
| 4      | `len`          | Image length in bytes, header included                    |
| 8      | `crc32`        | CRC-32 over bytes `[12, len)`, stored without inversion   |
| 12     | `flag_version` | Flags in the low 16 bits, version in the high 16 bits     |
| 16     | `offsets[]`    | Partition offsets from the start of the header; 0 = empty |

Version 1 declares three offsets (a 28-byte header). Version 2 declares four
(a 32-byte header), as OpenWrt's `trx -2`, Binwalk and Unblob read it.

Root `format_metadata` has kind `trx`:

| Field                    | Meaning                                                   |
| ------------------------ | --------------------------------------------------------- |
| `version`, `header_size` | Header version (1 or 2) and its size (28 or 32 bytes)     |
| `declared_length`        | `len`                                                     |
| `header_crc32`           | The stored `crc32` field                                  |
| `crc_verified`           | Whether the recomputed CRC matches `header_crc32`         |
| `flags`                  | The raw low 16 bits of `flag_version`; bits are not named |
| `offsets`                | Every offset slot the version declares, zeros included    |
| `partition_count`        | Number of nonzero offsets                                 |
| `trailing_bytes`         | Bytes in the file after `len`                             |

Inventory exposes one `partition-<slot>.bin` occurrence for each nonzero
offset slot, with entry metadata `{ kind: "trx-entry", slot }`. Each
partition runs from its offset to the next nonzero offset, and the last runs
to `len`, so alignment padding written by `trx -a` stays inside the last
partition and bytes after `len` are reported as `trailing_bytes`. Linux's
[TRX parser](https://github.com/torvalds/linux/blob/master/drivers/mtd/parsers/parser_trx.c#L99-L107)
also ends each partition at the next one, but ends the last at the end of
the flash device rather than at `len`. Partition names stay neutral because
vendors put different contents in the same slot; commonly slot 0 is an LZMA
loader or the kernel, and a later slot is the root filesystem.

## CRC check and coverage

REA streams bytes `[12, len)` through CRC-32. TRX stores the register without
the final inversion, the same convention as a DFU suffix, so the check is
recorded as a `dfu-crc32` pair on the root occurrence. Under the default
`fail` integrity policy a mismatch fails inspection and extraction with
`reason: "integrity"`. Under `record-and-continue`, `crc_verified` is `false`,
the root records the contradiction, and the partitions stay listed and
extractable as observed bytes.

For a version 2 image, OpenWrt's `trx -2` computes the CRC with 8 bytes of
the fourth partition set to `0xFF`: bytes 22 to 29 from `offsets[3]`, the
`stable` and `try1` to `try3` flags of the Linksys header there, which the
boot loader changes on the device. It then writes the original bytes back.
When `offsets[3]` is nonzero and the file holds at least 32 bytes from it, the
size the tool requires, REA also accepts the CRC computed that way. Only those
8 bytes, within `len`, are set; every other byte must still match. A version 1
image, or a version 2 image without a fourth partition, is checked over its
stored bytes only. On a mismatch, `observed_crc32` is the CRC of the stored
bytes.

Coverage is `complete` when the partitions account for every byte after the
header. It is `unknown`, with a limitation naming the byte count, when bytes
sit between the header and the first partition, when every offset is zero, or
when bytes follow `len` in the file.

REA refuses a header whose version is not 1 or 2, whose `len` is shorter than
the header or longer than the file, or whose nonzero offsets point inside the
header, reach `len`, or do not rise strictly.

## Verification scope

Source tests cover version 1 and version 2 headers, zero offset slots,
padding and trailing bytes, a gap before the first partition, an image with no
partition, the CRC against a transcription of OpenWrt's `crc32buf`, version 2
images laid out and checksummed the way `trx -2` writes them (including the
Linksys flag bytes across a read chunk boundary and a fourth partition below
32 bytes), `fail` versus `record-and-continue` CRC mismatches, and truncated
or malformed headers and offsets. Tests use synthetic images; no vendor firmware sample was
checked.

Broadcom's own `trxhdr.h` declares five offsets for version 2, while OpenWrt,
Binwalk and Unblob read four. REA reads four, so a fifth Broadcom offset, if
present, stays inside the last partition's bytes.
