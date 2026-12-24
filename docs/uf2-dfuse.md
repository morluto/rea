# UF2 and DfuSe images

REA inventories UF2 (Microsoft's USB Flashing Format) and DfuSe (ST's DFU
update container, `.dfu`) files through `inspect-artifact` /
`inspect_artifact`, and materializes their decoded bytes through
`extract-artifact` / `extract_artifact`. UF2 is the drag-and-drop format of the
RP2040 and RP2350 bootloaders, of TinyUF2 on ESP32-S2 and ESP32-S3, and of
`esptool merge-bin --format uf2`. Decoding is static and needs no external tool.

```sh
rea inspect-artifact ./firmware.uf2 --json
rea inspect-artifact ./firmware.dfu --detail summary --evidence_output evidence.json --json
rea extract-artifact ./firmware.uf2 --json
```

For MCP, open the file with `open_binary`, then call `inspect_artifact`. Summary
delivery retains the complete Evidence; use `parent_evidence_id` with
`inspect_analysis_view` to read selected regions and fields. `extract_artifact`
returns a fresh `output_root` containing one raw file per region.

## Delivery

`inspect_artifact` follows the shared
[agent result budget and delivery rules](reference/limits-and-recovery.md#agent-result-budget).
On the CLI, `--detail summary` requires `--evidence_output PATH`.

## Recognition

A UF2 inventory requires a complete first block of 512 bytes with
`0x0A324655` and `0x9E5D5157` at the start and `0x0AB16F30` at the end.
If both start values are present but the file ends before byte 512,
inspection and extraction stop with the required block size and the
observed end offset. A partial block after a complete first block instead
leaves the earlier regions readable with unknown coverage.

A complete DfuSe file starts with `DfuSe` and version 1. It ends with a 16-byte
DFU 1.1a suffix with `bcdDFU` `0x011A`, the `UFD` signature and `bLength` 16.
CRC verification happens during decoding.

MCP's `open_binary` can select an incomplete file. In both the CLI and MCP,
inspection and extraction report `truncated` with `available_bytes` and
`required_bytes` in two cases.

- Below 27 bytes, the file ends within or immediately after `DfuSe`, or
  has version 1 after the signature. The minimum is 27 bytes.
- At 27 bytes or more, the file starts with `DfuSe` and version 1, lacks a
  valid suffix and ends before `DFUImageSize`. REA reports the declared size
  as `required_bytes`.

When a producer excludes the suffix from `DFUImageSize`, the complete file
is 16 bytes longer. A copy that reaches the declared size but lacks the
suffix can go unrecognized. Obtain the complete update from its source
before retrying.

Recognition uses file bytes. The container formats are `uf2` and `dfuse`.
When a file contains only `D`, general artifact recognition selects `dds`
because that byte also starts the DDS signature.

## UF2 regions and metadata

Each entry is one address-contiguous region of one family's main-flash
payloads, named `family-0x<familyID>/0x<start>-0x<end>.bin` with an inclusive
end address, for example `family-0xe48bff56/0x10000000-0x1000ffff.bin`. Blocks
without the familyID flag (`0x2000`) go under `no-family/`. Families are
separate address spaces: a multi-family file, such as a Pico SDK image for both
RP2040 and RP2350, has a region per family even at the same addresses. Gaps are
never filled.

Region `format_metadata` (`uf2-region`) records `family_id` (or `null`),
`family_name`, `start_address`, `end_address`, `length`, `block_count`, and
`first_file_block`/`last_file_block`. These are the lowest and highest zero-based
file positions of contributing blocks. Blocks in between can belong to another
region or family. The UF2 block numbers can also differ from file order.
`family_name` is REA's
label, not file content. It comes from a small table copied from Microsoft's
`uf2families.json` at commit
[`cf3bd7f9`](https://github.com/microsoft/uf2/blob/cf3bd7f9c274b949528f8cd6a19eef2502a687d2/utils/uf2families.json),
which the root's `family_name_registry` names. The table covers the ESP32
family, ESP8266, RP2040, the RP2350 and RP2XXX download families, STM32F4,
nRF52840, SAMD21 and SAMD51. It also covers the families that LibreTiny builds
for and the registry lists: RTL8710A, RTL8710B, RTL8720C, RTL8720D, BK7231U,
BK7231N, BK7251 and BL602. Other IDs, LibreTiny's LN882H among them, keep their
value with `family_name: null`. A familyID names a target family; it does not
establish the CPU state, memory map or entry point.

Root `format_metadata` (`uf2`) records:

| Field                                                      | Meaning                                                                                                                               |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `block_count`, `trailing_bytes`                            | Complete 512-byte blocks, and bytes after the last complete block                                                                     |
| `invalid_block_count`                                      | Blocks with a wrong magic number, a payload over 476 bytes, an MD5-flagged payload over 452 bytes, or a payload that wraps past 4 GiB |
| `flash_block_count`                                        | Valid main-flash blocks, the only source of region bytes                                                                              |
| `not_main_flash_block_count`, `file_container_block_count` | Blocks with flag `0x1000` as file containers, otherwise blocks with flag `0x1` as not main flash; both still contribute numbering     |
| `md5_block_count`, `extension_tag_block_count`             | Blocks that declare an MD5 flash region (`0x4000`) or extension tags (`0x8000`)                                                       |
| `undefined_flag_block_count`                               | Blocks setting flag bits the UF2 specification does not define                                                                        |
| `family_count`, `family_name_registry`                     | Distinct familyIDs among main-flash blocks, and the registry revision of `family_name`                                                |
| `numbering_group_count`                                    | Groups of valid blocks that share a familyID (or none) and a declared block count                                                     |
| `missing_block_count`                                      | Block numbers below a group's block count that no valid block carries                                                                 |
| `ambiguous_numbering_group_count`                          | Groups whose numbers appear at unequal counts of target addresses                                                                     |
| `repeated_block_count`, `out_of_order_block_count`         | Blocks whose number already appeared in their group, and blocks numbered at or below the previous block of their group                |
| `block_number_out_of_range_count`                          | Blocks numbered at or above their block count, or with a block count of 0                                                             |
| `region_count`, `data_bytes`, `duplicate_bytes`            | Regions, unique decoded bytes, and bytes rewritten with identical values                                                              |

Numbering is grouped by familyID because a bootloader ignores every field of
another family's block, including its numbering. For example, esptool numbers
each merged input file from 0, so inputs with equal block counts share a group.
REA counts a number sent twice to the same address once for coverage. If some
numbers appear at more addresses than others, a copy may have lost a block.
Coverage is then unknown and a limitation names the group.

Complete coverage describes the captured blocks. Even when every number appears
at the same count of addresses, the original grouping can be unknown. With
blocks numbered `0, 0, 1, 1` at four consecutive locations, either block 0 can
pair with either block 1. REA reports one contiguous region and warns about the
reuse even though `ambiguous_numbering_group_count` is zero. Check the source
layout before treating that region as a single program. A repeated number at
different flash addresses can also appear in a partial sequence. In that case
the warning accompanies the missing-block report.

Separate numbering sequences can also share one region. For example, a
standalone block followed by a two-block sequence at adjacent addresses gives
one extracted file. REA names the first pair with different block counts in an
address space or standalone blocks at distinct addresses. Only nonempty,
validly numbered main-flash payloads count for these warnings. Recognized
RP2350-E10 preamble blocks and identical resends at the same address do not
trigger them. The warnings leave coverage and extracted bytes unchanged.

Raspberry Pi picotool deliberately prepends one RP2350-E10 workaround block
whose number is 0 and declared block count is 2. Blocks matching picotool's
[`check_abs_block`](https://github.com/raspberrypi/picotool/blob/2041936441b48a3cc53ae3da9e805229fe8f4e18/elf2uf2/elf2uf2.cpp#L139-L150)
are complete on their own. The reader preserves their bytes and payload regions
and explains this exception in a limitation. A group containing an ordinary
absolute block still needs its declared block numbers.

### Distinguish repeated numbers from repeated writes

Compare `repeated_block_count` with `duplicate_bytes` before discarding
a block as a resend. Suppose two main-flash blocks in one family each
declare a block count of two and carry the same four bytes.

| Block numbers | Target addresses   | `repeated_block_count` | `duplicate_bytes` | `data_bytes` |
| ------------- | ------------------ | ---------------------- | ----------------- | ------------ |
| 0, 0          | `0x1000`, `0x1004` | 1                      | 0                 | 8            |
| 0, 1          | `0x1000`, `0x1000` | 0                      | 4                 | 4            |

In the first case, dropping the second block would lose four bytes.
Coverage is unknown because number 1 is missing. In the second case
both numbers are present and coverage can be complete even though the
second block adds no new bytes.

## UF2 facts, limitations and failures

| Situation                                                     | Outcome                                                                                             |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Blocks out of address order                                   | Sorted into regions                                                                                 |
| Blocks numbered at or below the previous block of their group | Counted in `out_of_order_block_count`; the spec lets blocks arrive in any order                     |
| An address written twice with the same value in one family    | Accepted and counted in `duplicate_bytes`                                                           |
| An address written twice with different values in one family  | Fails, naming the family, the address and the block spans of both writes                            |
| The same addresses in different families                      | Separate regions; never a conflict                                                                  |
| Numbered blocks absent from a group                           | Regions are returned; coverage is unknown and a limitation names the groups                         |
| Reused numbers at unequal address counts                      | Regions are returned; coverage is unknown and a limitation names the groups                         |
| An invalid block                                              | Excluded; coverage is unknown and a limitation names the first one and its offset                   |
| A partial final block                                         | Excluded; coverage is unknown and the file may be truncated                                         |
| Block numbers at or above the block count                     | Payloads are kept; coverage is unknown                                                              |
| Not-main-flash blocks (`0x1`)                                 | Excluded from regions; count and bytes are reported; their numbering can still change coverage      |
| File-container blocks (`0x1000`)                              | Excluded from regions; their files are not reconstructed, so coverage is unknown                    |
| MD5 (`0x4000`) and extension-tag (`0x8000`) blocks            | Counted and reported as a limitation; neither is decoded or verified                                |
| A block with flag bits the specification does not define      | Still decoded; coverage is unknown and a limitation names the bit count and the first block's flags |
| Nonzero bytes after the payload of an ordinary block (below)  | Not examined; coverage is unknown and a limitation names the byte count and the first offset        |

After recognition, REA excludes and reports individual blocks with invalid
framing. Each block carries its own framing and address, so its neighbours
stay readable. An MD5-flagged (`0x4000`) block whose payload exceeds 452 bytes
overlaps the reserved 24-byte MD5 metadata and is excluded as invalid. A block
excluded as invalid is not counted in `md5_block_count` or
`extension_tag_block_count`; those count only blocks that pass framing.

The MD5 structure is not checked because it is not a checksum of the block's
bytes in the file. It names a region of device flash, usually aligned to erase
pages, whose MD5 a flashing tool compares to skip writing. Producers also
disagree on its place: the specification puts it in the last 24 bytes of the
data area, while esptool v4.12.0 and v5.6.0 write it right after a shorter final
payload, so those 24 bytes hold zeros or part of that structure.

The specification pads the rest of the 476-byte data area with zeros.
File-container blocks store their file name there, and MD5 and extension-tag
blocks store their structures there. In every other block, not-main-flash
blocks included, a nonzero byte after the payload is data that REA does not
read.

REA recognizes the five flags defined by the UF2 specification: `0x1`,
`0x1000`, `0x2000`, `0x4000`, and `0x8000`. A block that sets any other bit is
still decoded, because the five defined flags each change how a block reads
and an undefined bit may do the same. The result reports the count and the
first such block's flags and leaves coverage unknown.

## DfuSe regions and metadata

Each nonempty element is one entry at its own file range, named
`target-<t>/element-<e>-0x<start>-0x<end>.bin` with zero-based target and
element indexes, for example `target-0/element-0-0x08000000-0x0800ffff.bin`.
Elements are never merged. Each occurrence's `source_location` is the byte range
of the element data in the file.

Empty elements retain their positions in the numbering. For example,
if target 0 starts with an empty element followed by two bytes at address
`0x10`, inspection and extraction both use
`target-0/element-1-0x00000010-0x00000011.bin`. The root reports
`element_count: 2` and `empty_element_count: 1`. Coverage can be
`complete` with just that one file, or even with no files when every
element is empty.

Element `format_metadata` (`dfuse-element`) records `target_index`,
`alternate_setting`, `target_name`, `element_index`, `start_address`,
`end_address` and `length`. `target_name` is `null` when `bTargetNamed` is 0;
otherwise it is `szTargetName` up to its first NUL, one character per byte.
If nonzero data follows that NUL inside a named target’s name field, REA
reports its first file offset and marks coverage `unknown`. The displayed
name, element bytes and CRC result are unchanged.
`compare_artifacts` treats an element's alternate setting and target name as
its declaration, so the same bytes moved to another device memory are
`changed` in `metadata`.

Root `format_metadata` (`dfuse`) records:

| Field                                                | Meaning                                                                                     |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `image_size`, `target_count`                         | `DFUImageSize` and `bTargets` from the prefix                                               |
| `element_count`, `empty_element_count`, `data_bytes` | All elements, elements of 0 bytes (which have no entry), and element data bytes             |
| `overlapping_element_count`                          | Elements that overlap an earlier element in address order within the same alternate setting |
| `device_version`, `product_id`, `vendor_id`          | `bcdDevice`, `idProduct` and `idVendor` from the suffix                                     |
| `suffix_crc`, `computed_crc`                         | The stored `dwCRC`, and the same CRC computed over every byte before it                     |

Before using `data_bytes` to estimate how much memory an image covers,
group the element ranges by `alternate_setting` and count each address
once within its group. Distinct target names can share a setting.
For example, suppose targets A and B each contain the same two bytes.
A starts at `0x10` in setting 0.

| B's setting | B's start | `data_bytes` | `overlapping_element_count` | Distinct addressed bytes |
| ----------- | --------- | ------------ | --------------------------- | ------------------------ |
| 0           | `0x10`    | 4            | 1                           | 2                        |
| 1           | `0x10`    | 4            | 0                           | 4                        |
| 0           | `0x12`    | 4            | 0                           | 4                        |

All three inventories retain both files with `complete` coverage. Only
the first reports an overlap, even though the two elements agree on
every byte in that range.

Recognition already requires `bVersion` 1 and `bcdDFU` `0x011A`, so they are
not repeated. The DFU suffix CRC is CRC-32 without the final inversion, as
dfu-util stores and checks it.

Producers disagree on `DFUImageSize`. UM0391 calls it the file length, and
dfu-util's `dfuse-pack.py` writes that value since commit `ee6b393d`
(2020-10-08). Earlier `dfuse-pack.py` and MicroPython's `tools/dfu.py`
(checked at `cb99ca98`) write the length before the suffix, and an ST community
report describes ST's DfuFileMgr the same way; REA has not run DfuFileMgr.
dfu-util's own parser ignores the field. REA accepts either value and keeps the
declared one in `image_size`.

## DfuSe facts, limitations and failures

| Situation                                                                          | Outcome                                                                                             |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `dwCRC` differs from the computed CRC                                              | Follows `integrity_policy`, below                                                                   |
| A target without the `Target` signature                                            | Fails with its byte offset                                                                          |
| `DFUImageSize` that equals neither the file length nor the bytes before the suffix | Fails with the declared size, the suffix offset, the file length and whether the suffix CRC matches |
| A target size or an element size that disagrees with the bytes that hold it        | Fails with the byte offset and the declared and available sizes                                     |
| An element whose address range wraps past `0xFFFFFFFF`                             | Fails with its byte offset                                                                          |
| Overlapping elements of one alternate setting                                      | Kept as separate entries; a limitation names the first four; coverage is unaffected                 |
| The same addresses in different alternate settings                                 | Separate entries; an alternate setting selects a device memory                                      |
| Elements of 0 bytes, and targets with no elements                                  | No entry; counted; a limitation names the first four, with address and alternate setting            |

A CRC mismatch is an integrity contradiction, never proof of a cause. With the
default `integrity_policy` `fail`, inspection and extraction fail with
`artifact_integrity_mismatch`, whose details carry `algorithm: "dfu-crc32"`,
`declared_crc32` and `calculated_crc32`. With `record-and-continue`
(CLI `--integrity-policy record-and-continue`), the root occurrence becomes
`mismatched`, `integrity_contradictions` records the pair for logical path `.`,
and extraction carries that contradiction, because every element came from the
contradicted container. The root occurrence has no `declared_integrity`: that
field holds entry digests, so the declared CRC appears in the contradiction and,
as a number, in `suffix_crc`. Under `fail`, the elements are hashed before the
mismatch is raised.

## Limits

Each file must be at most 128 MiB. The UF2 decoder reserves at most 476 bytes
per complete block before reading, merges payloads into regions of at most the
same total size, and keeps one numbering entry per valid block, so its peak is
about twice the decoded bytes. It retains at most 65,536 regions as entries; the
order of blocks does not count against that bound. The DfuSe decoder holds the
file once, serves elements as views of it, and retains at most 65,536 elements
with bytes as entries; empty elements are only counted. These are fixed
resource bounds, not format limits, and fail as limits (`file-size` and
`capacity`) with no runtime override. Configurable ceilings are tracked in
[#6176](https://github.com/morluto/rea/issues/6176).

Decoded regions are cached only for the reader's lifetime, and each open checks
the admitted carrier identity again. These readers share the Intel HEX
reader's region streams, cancellation and close behavior.

## Analyzing a region

Select the UF2 family or DfuSe target and use `extract_artifact` with the
desired `occurrence_ids`. Two targets can share an address. A region may
hold only data, such as DfuSe option bytes.

For suspected code, follow the [region analysis steps](hex-records.md#analyzing-a-region).
Confirm the CPU, mapping and entry independently. The default raw loader
starts analysis at file offset zero. For a [Cortex-M image](providers/raw-binary.md#arm-m-profile-images)
with a header, give the vector table address separately to derive Reset.

## Verification

Fixtures written from the UF2 specification and from ST UM0391 cover block and
element layouts, numbering groups and reused numbers, families, rewrites and
conflicts, invalid and partial blocks, not-main-flash and file-container blocks,
structural faults, overlaps, both integrity policies, accepted boundaries beside
each refusal, resource refusals, inventory, extraction, comparison and reader
identity checks. The reader lifecycle (cancellation, close and stream
ownership) is covered by the Intel HEX reader tests, which exercise the shared
reader. Two DfuSe fixtures are byte-identical, CRC included, to what the
`build()` functions of dfu-util's `dfuse-pack.py` (at `f9a537c9`) and
MicroPython's `tools/dfu.py` (at `cb99ca98`) produce for the same image, one for
each `DFUImageSize` convention. Those functions were transcribed and run under
Python 3; the scripts themselves were not run. CLI and stdio MCP tests exercise
the same artifact provider and advertised schemas.

`npm run verify:uf2` runs esptool's `merge-bin --format uf2` on generated
inputs at known addresses, with and without MD5, with 256-byte payloads, with
two inputs of equal block count, and on a concatenation of two chips' outputs.
Inspection and extraction must return every input at its address under
esptool's own familyID. It passed with esptool v4.12.0 and v5.6.0 on macOS. Set
`REA_ESPTOOL_PYTHON` to a Python that runs `-m esptool`. Pico SDK, picotool,
`uf2conv.py`, TinyUF2 and real DfuSe producers remain unverified, and no device
accepted these files in REA's tests.
