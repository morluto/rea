# U-Boot legacy uImage containers

`inspect-artifact` and `extract-artifact` recognize the big-endian
`0x27051956` legacy uImage signature regardless of filename. A file that ends
just before the last signature byte is recognized and reported as a truncated
header. They read local stored bytes without booting, executing, decompressing
or modifying the image.
FIT is a different format; its analysis is outside this reader.

The same domain header/table facts and artifact reader serve CLI and MCP.
The root is an archive with unknown executable architecture. The header's CPU,
OS, type, compression, load address and entry address are declarations, not proof of
compatible or executable payloads. Raw numeric identifiers remain available
alongside names. Type names cover every image type in the pinned
`include/image.h`, using U-Boot's `mkimage -T` names; `IH_TYPE_LOADABLE` (22)
has none and is named `loadable`. Unrecognized identifiers have the name
`unknown`, add a limitation, and leave coverage `unknown`.

By default, both the header CRC32 and payload CRC32 must match for
inventory to succeed. `payload.bin` contains the complete stored payload.
Multi-file images also expose `image-0.bin`, `image-1.bin`, and so on. These
component names are generated from table order. Components follow the zero-terminated big-endian size table, with four-byte
padding after every nonfinal component. Script images use the same table.
When the table declares a first component, its stored script bytes appear
in `image-0.bin`. Component physical source
ranges and content hashes retain precise provenance. Extraction writes the complete
payload and every component, so multi-file output can approach twice the input
size. Compressed payloads remain compressed.

U-Boot does not pad a legacy image, so the image ends at the 64-byte header plus
the declared payload size. Bytes after that point, such as a root filesystem
appended after a kernel or partition padding, belong to no entry. Coverage is
then unknown, and a limitation gives their length and starting offset.

The fixed 32-byte name field is retained as `name_bytes_hex`. `name` contains
the UTF-8 bytes before the first NUL, or null when those bytes cannot be decoded
exactly. For example, a producer can truncate a multibyte character at the
32-byte boundary; replacement characters do not establish a source name.

## Check whether a script component exists

Before selecting `image-0.bin`, check the root's `format_metadata.type_name`
and `sub_image_count`. A file named `boot.scr` can have `complete` coverage
and a verified CRC without exposing a script component.

| Header type  | Stored payload                           | `sub_image_count` | Children                     |
| ------------ | ---------------------------------------- | ----------------- | ---------------------------- |
| `script` (6) | Four zero bytes                          | 0                 | `payload.bin`                |
| `script` (6) | Size 5, zero terminator, five data bytes | 1                 | `payload.bin`, `image-0.bin` |
| `kernel` (2) | Same 13 bytes as above                   | 0                 | `payload.bin`                |

In the first case the first size word ends the table immediately. In the
last case the reader uses the header type and leaves the payload intact,
even though its bytes could be read as a component table.

## Extract one component by its file range

Use `source_location` to match a component to a known range in the
original image. For example, two components of three and two bytes
require a 12-byte size table including the zero terminator. After the
64-byte header, `image-0.bin` starts at offset 76. Offset 79 holds
padding, so `image-1.bin` starts at 80. The complete `payload.bin`
covers all 18 bytes from offset 64, including the table and padding.

```sh
rea inspect-artifact ./multi.img --detail complete --json
```

In the `inventory_artifact` substep, find the occurrence whose
`source_location.offset` is 80 and whose `source_location.length` is 2.
Set `component_id` to its `occurrence_id` and choose a fresh directory.

```sh
rea extract-artifact ./multi.img --occurrence-id "$component_id" --output-root "$PWD/selected" --json
```

This writes only `selected/image-1.bin`. Extracting all three entries
would write 23 bytes because the components overlap the stored payload.

## Locate bytes after the last component

Use the end of `payload.bin` to distinguish bytes inside the declared
payload from bytes appended to the image. For example, a multi-image
with one three-byte component uses eight bytes for the size and terminator.
The component occupies offsets 72 through 74. Suppose two more bytes follow.

- With `payload_size` 13, offsets 75 and 76 belong to `payload.bin` alone.
  Coverage can be `complete` even though extracting `image-0.bin` omits them.
- With `payload_size` 11, the same offsets fall outside the payload. Coverage
  is `unknown` and the limitation identifies two bytes starting at offset 75.
  Extracting `payload.bin` also omits them.

## Inspecting a payload after a CRC mismatch

A header CRC32 mismatch makes the header malformed under either integrity
policy. For a payload CRC32 mismatch, the default policy fails with
`artifact_integrity_mismatch`. To inspect the stored bytes while keeping
the discrepancy visible, run:

```sh
rea inspect-artifact firmware.bin --integrity-policy record-and-continue --json
```

Check the root occurrence for `format_metadata.crc_verified: false` and
the `crc32` entry for `.` in `integrity_contradictions`. A verified hash
on `payload.bin` describes the bytes REA read. It does not resolve the
disagreement with the declared CRC32.

With the same policy, a malformed multi-image or script size table can
leave only `payload.bin` available, even when the payload CRC32 matches.
Check the limitations before selecting components. Coverage is `unknown`
in this case. The component count ceiling still applies.

## Bounded work and retained facts

The reader admits at most 4,096 components, a resource policy rather than a
format maximum. It reads at most 16,388 bytes for the size table and refuses a
structurally possible excess count as a capacity limit before its remaining
payload CRC scan. If the observed size entries, minimum terminator and component
bytes cannot fit in the declared payload, the table is malformed and the
selected integrity policy applies.
Shared artifact identity hashing has separate cost. The
same prefix participates in the native incremental CRC32 calculation; no
custom bytewise CRC table or full-payload buffer is retained. Remaining CRC
reads use 256 KiB chunks; member streams use 64 KiB chunks. Parsed facts are cached for one reader. Carrier state is checked during
directory preparation, at member open and after stream completion; metadata
getters return the retained facts. Close joins active member
pipelines and final validation before releasing the descriptor; failed cleanup
remains owned for retry.

Prefer a retained summary when only a few facts are needed:

```sh
rea inspect-artifact firmware.bin --detail summary \
  --evidence_output firmware.evidence.json --json
rea extract-artifact firmware.bin --json
```

With MCP, `inspect_artifact` with `detail: "summary"` retains the complete
Evidence. Use `inspect_analysis_view` and its `parent_evidence_id` for exact
logical paths, batches of occurrence/content IDs, selected fields and pages.
Coverage and limitations remain attached. Retained views are historical
observations tied to the saved Evidence. Complete Evidence remains available;
these views do not narrow the examined inventory.

## Verification scope

The public OpenWrt 24.10.0 GL-AR150 initramfs kernel is checked against its
[published digest](https://downloads.openwrt.org/releases/24.10.0/targets/ath79/generic/sha256sums):
`027c60a7061462d8145b11efa23ab02b334acb9a23a215f9095860b632ace4ff`.
Independent `mkimage`/`dumpimage` 2023.01 provide producer and extraction
oracles. Generated containers use real host ELF files, system metadata and
stored gzip bytes; their declared ARM64, VxWorks or RISC-V labels do not prove
boot/runtime compatibility. U-Boot's identifier and alignment definitions are
pinned to commit `ece349ade2973e220f524ce59e59711cc919263f`.

Source and compiled CLI/full/compact MCP tests cover aligned component ranges,
unknown identifiers/text, malformed/truncated inputs, CRC failures, capacity,
source changes, cancellation, pending reads, final validation and cleanup
retry. No target runtime or decompressor behavior is verified.
