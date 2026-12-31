# Silicon Labs GBL images

`inspect-artifact` and `extract-artifact` read Silicon Labs GBL version 3
files. The Gecko and Simplicity bootloaders install these files on EFR32 and
EFM32 parts, such as those in Zigbee, Thread and Z-Wave sticks, plugs, bulbs
and locks. REA recognizes the 8-byte header tag at offset 0, whatever the file
is called.

```sh
rea inspect-artifact ./coordinator.gbl --json
rea extract-artifact ./coordinator.gbl --json
```

REA reads the file offline. It does not verify signatures, decrypt or
decompress payloads, or run code.

## Entries

| Path                                            | Bytes                                                          |
| ----------------------------------------------- | -------------------------------------------------------------- |
| `program-<n>-<start>-<end>.bin`                 | Program data at its flash address, joined as described below   |
| `bootloader-<n>-<start>-<end>.bin`              | A bootloader upgrade at its flash address                      |
| `metadata-<n>.bin`                              | Vendor metadata, often JSON                                    |
| `compressed-program-<n>-<start>.lz4` or `.lzma` | Stored compressed program data                                 |
| `delta-<n>-<start>.bin`, `.lz4` or `.lzma`      | A delta payload, which needs the version already on the device |
| `secure-element-upgrade-<n>.bin`                | A Secure Element upgrade blob                                  |

Each entry's `format_metadata` (`silabs-gbl-entry`) records its `role`,
`start_address`, `end_address`, `length`, `tag_count`, `erased_fill_bytes` and
`vector_table`. Addresses are null when the tag declares none. `vector_table`
holds the first two words of a program or bootloader region when they fit a
Cortex-M vector table: an aligned stack pointer in SRAM, and an odd Reset
address inside the region. It is null otherwise.

### Joined program regions

Builds often split one program into several tags a few bytes apart. The vector
table is then in one tag and the code in another. REA joins a program tag to
the one before it when it starts at or after the end of that tag, within the
same 2 KiB flash page.

The bootloader erases a page before it writes there, so unwritten bytes in that
page read as `0xff`. REA fills the gap with that value. `erased_fill_bytes`
counts the filled bytes, and a limitation names the first four regions. 2 KiB is the
smallest flash page on the supported parts. A tag in a later page stays a
separate entry.

REA fills nothing when another tag may write to the gap: the file holds
encrypted data, a compressed or delta payload, a tag REA does not know, or a
bootloader inside the program's range. The filled bytes in a file never exceed
its stored program bytes. When program tags overlap or are out of address
order, every tag is a separate entry and coverage is `unknown`.

For example, tags at `0x4000` (564 bytes) and `0x4238` become one region from
`0x4000` with four filled bytes.

## Root facts

Root `format_metadata` has kind `silabs-gbl`:

| Field                                          | Meaning                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `format_version`, `type`                       | Raw header values                                                                                |
| `encrypted`, `signed`                          | Whether the type or tags declare AES-CCM, and whether the type declares an ECDSA P-256 signature |
| `application`                                  | Declared type bits and names, version, capabilities and product ID, or null                      |
| `bootloader_version`, `secure_element_version` | Declared versions, or null                                                                       |
| `program_region_count`, `program_bytes`        | Joined regions, and program bytes stored in the file                                             |
| `encrypted_bytes`                              | Bytes in encrypted data tags                                                                     |
| `tags`, `omitted_tags`                         | The first 32 tag headers, and how many more there are                                            |
| `declared_crc32`, `computed_crc32`             | The end tag's CRC-32 and the value REA computes                                                  |
| `trailing_bytes`                               | Bytes after the end tag                                                                          |

A CRC mismatch follows `integrity_policy`. Under `fail`, inspection and
extraction stop. Under `record-and-continue`, the mismatch is recorded as a
contradiction of the root.

## Encrypted files

Many retail devices ship encrypted updates. `encrypted` is then `true`,
coverage is `unknown`, and a limitation gives the number of encrypted bytes.
The encrypted tags appear in `tags` with their offsets, and no program entry
exists. The key is stored in the device, not in the file.

A bootloader refuses a file that declares encryption and also holds plain
content, and one that repeats a tag allowed once, such as `application`. REA
lists what the file holds, reports the conflict and leaves coverage `unknown`.

## Open the program

The GBL does not name the chip. EFR32 Series 1 parts use a Cortex-M4 and
Series 2 parts a Cortex-M33. Confirm the part from the device, extract the
program region, and pass its start address. This example relies on a
`vector_table` at the start of the region:

```sh
rea list-procedures ./program-0-0x00004000-0x00041b6f.bin \
  --target-format raw-binary --architecture arm \
  --architecture-variant armv8-m.main --base-address 0x4000 \
  --provider ghidra --json
```

See [raw-binary analysis](../../providers/raw-binary.md) for vector table and
entry point options.

## Refusals and limits

A file that ends before its end tag is `truncated`, with the bytes required for
the next tag. A header with another major version is unsupported. A tag shorter
than its own fields, or a region that wraps past `0xffffffff`, is malformed.
Tags with undefined IDs are counted and leave coverage `unknown`, as do bytes
other than `0x00` or `0xff` after the end tag.

REA reads files up to a fixed 32 MiB and 65,536 tags. See
[limits and recovery](../../reference/limits-and-recovery.md). A Zigbee update (`.ota`)
that holds a GBL is a different container. Extract the GBL from it first.

## Verification scope

The tag layout follows the definitions in Silicon Labs' Simplicity SDK
2025.6. Tests use synthetic files for tag decoding, region joining, encryption,
CRC checks, truncation at every length and malformed fields. LZ4, LZMA, delta
and Secure Element tags were not checked against vendor files.
