# ESP-IDF Non-Volatile Storage (NVS) partitions

`inspect_esp_nvs` (`rea inspect-esp-nvs`) decodes ESP-IDF v1 and v2 Non-Volatile
Storage (NVS) flash partitions directly from either a carved `nvs.bin` file or a
4096-byte aligned slice of a raw ESP32/ESP8266 SPI flash dump without executing
target code.

## When to use it

When `inspect_artifact` classifies a standalone carved partition as `esp-nvs`
or reports a populated `data/nvs` partition inside an `esp-flash-image` dump
(typically at `0x9000`), use `inspect_esp_nvs` to inspect its persisted
configuration state:

- Verify 4096-byte NVS page headers, sequence numbers, v1/v2 format markers,
  and 2-bit slot state bitmaps (`empty`, `written`, `erased`, plus a count of
  `illegal` slots). Page `state` is ESP-IDF's `PageState`: `empty`, `active`,
  `full`, `freeing`, `corrupt` (0xfffffff0, written by firmware), `invalid` (0)
  or `unknown`. `header_crc_valid` is reported separately, and
  `entries_decoded` says whether the page's entries were walked. It is true
  only for a page whose header CRC32 is valid, whose format byte is v1
  (`0xff`) or v2 (`0xfe`), and whose state is `active`, `full` or `freeing`;
  an active page with a valid header CRC32 but any other format byte has
  `entries_decoded: false` and increments `undecoded_page_count`.
- Reconstruct namespace tables (`ns_index = 0`), primitive settings (`u8`..`u64`,
  `i8`..`i64`, and `float`/`double` as `value_float`), UTF-8 strings (`sz`), v1
  single-page blobs, and v2 multi-chunk `BLOB_IDX` + `BLOB_DATA` payloads with
  SHA-256 digests and bounded hex previews.
- Mark an older setting `superseded: true` when a complete replacement for the
  same namespace, key bytes and type has a higher page sequence number or occupies a
  later slot on the same page.
- Verify ESP-IDF `esp_rom_crc32_le(0xFFFFFFFF, ...)` checksums on every page
  header, 32-byte item header, and variable-length payload, and apply ESP-IDF's
  item-header consistency rules (`Item::checkHeaderConsistency`): span per
  type, chunk index, and a variable item's span matching its length. An item
  header that fails its CRC32 or a consistency rule is not trusted; the walk
  advances one slot so later intact keys remain visible, and the page's
  `inconsistent_item_count` counts it. A payload that fails its CRC32 is still
  reported, with `crc_valid: false` and `completeness: "crc_mismatch"`, and does
  not move the walk by itself.
- Report data where the page state or slot bitmap says there should be none.
  An `empty` page must read `0xff` throughout, and ESP-IDF treats any other
  content as corruption. A slot marked `empty` can hold an entry whose write
  lost power before its state was updated. Either case adds an anomaly with the
  first offset and makes coverage `partial`. An `erased` slot normally keeps
  its old bytes and is not reported.

Check `completeness` before using `superseded` to choose a value. For example,
if a newer copy of the string `host` fails its data CRC, both rows can show
`superseded: false`. The earlier row remains `complete`. The later row can
still show readable `value_text` with `completeness: "crc_mismatch"`. Treat
the earlier copy as the last intact observation and check `anomalies` for
the damaged page and slot.

### When a setting and its namespace point to different pages

An entry's `namespace` uses the selected name for its `namespace_id`,
even for a setting stored before that name was written. For example,
suppose page 0 (`seq_no: 12`) names namespace 1 `fresh`, while page 1
(`seq_no: 5`) names it `old` and stores the key `mode`. In
`rea inspect-esp-nvs nvs.bin --detail complete --json`, the `mode`
entry has `page_index: 1` and `namespace: "fresh"`. Follow the matching
`namespaces` row to page 0 for the name's source. Swapping the physical
pages changes both page indices but leaves the selected name unchanged.

### When two complete settings show the same key

Two `u32` entries in the same namespace can both display `é` and remain
`superseded: false` even with complete coverage. For example, if the first
slot stores `c3 a9` and the next stores `e9`, the second key displays as
Latin-1 and appears in `anomalies`. Both values remain distinct. If both
slots store `c3 a9`, the later complete entry supersedes the first.

Before combining rows by their displayed key, check the original dump.
The 16-byte key field starts eight bytes after each item's `file_offset`.
For entries at offsets 96 and 128, compare the bytes starting at 104 and
136 up to the first NUL in each field.

## CLI and MCP usage

```bash
# Standalone carved NVS partition
rea inspect-esp-nvs partitions/nvs.bin

# Directly inside a full ESP32 flash dump (offset 0x9000 = 36864, size 0x6000 = 24576)
rea inspect-esp-nvs esp32_flash.bin --partition-offset 36864 --partition-bytes 24576

# Summarize inline while retaining the complete decoded NVS Evidence bundle
rea inspect-esp-nvs partitions/nvs.bin --detail summary --evidence_output nvs.evidence.json
```

## Delivery and retained entries

`max_entries` limits the inline entry array. With `detail` omitted, the CLI and
MCP return complete decoded Evidence inline when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget).
A larger source returns the producer summary, which counts every decoded entry
and omits entry rows; the complete parent remains retained. The CLI publishes it
to its private retained-Evidence cache and reports the path in `evidence_bundle`,
with the budget, complete size and paging call in `delivery`. Pass
`--evidence_output /absolute/path/nvs.evidence.json` with `--detail summary` to
save the complete bundle at a chosen path instead. MCP returns the over-budget
summary when the session retains Evidence and offers `inspect_analysis_view`.

`detail: "complete"` requests the complete decoded Evidence inline even when it
exceeds the agent result budget; the MCP transport limit still applies.
`detail: "summary"` retains the complete Evidence and returns the producer
summary. Read retained entries, pages, namespaces or anomalies through
`inspect_analysis_view` with `kind: "esp-nvs"` or `kind: "evidence-json"`.

## Provenance and limitations

- Stored keys and values are preserved verbatim as local artifact observations.
- Decoded page summaries, namespaces, entries, and anomalies are accounted
  against `max_decoded_bytes` (default 32 MiB, up to 128 MiB) before report
  allocation; narrow full-flash dumps to the NVS region with `partition_offset`
  and `partition_bytes`, or raise `max_decoded_bytes` within its ceiling.
- With no explicit `partition_bytes`, a slice that ends at the file boundary
  inside the first page can still be recognized from its header bytes.
  `inspect_esp_nvs` reports
  `details.failure_kind: "truncated"`. Compare `available_bytes` with
  `required_bytes` for the reported field. A 20-byte header prefix needs
  32 bytes for `page_header`. A valid header in a 64-byte file needs
  4,096 bytes for `page`. Recover the missing bytes from the original dump.
- A `partition_offset` at or past the end of the file, or an explicit
  `partition_bytes` beyond the available bytes, is a malformed selection
  even if the header looks valid. Check the offset and available file length
  before retrying. Increasing the requested length cannot complete a short dump.
- XTS-AES encrypted NVS partitions are not decrypted. NVS encryption keeps page
  headers and entry-state bitmaps in plaintext and encrypts each entry, so an
  encrypted page has a valid header and every written item header unreadable;
  an anomaly says so and coverage is `partial`. Whole-flash encryption makes the
  page header itself fail CRC32, so the page is not decoded.
- Strings and keys that are not valid UTF-8 are not replaced: a string keeps its
  bytes as a blob digest and preview, and a key is shown byte-for-byte as
  Latin-1, each with an anomaly.
- Orphan `BLOB_DATA` chunks without a matching `BLOB_IDX` record are surfaced
  with `data_type: "blob_data_orphan"`. They carry
  `completeness: "missing_chunks"` when their own payload CRC32 is valid, and
  `completeness: "crc_mismatch"` otherwise.
  An older copy of a chunk whose newer copy a recovered blob used, which an
  interrupted page move leaves, is `data_type: "blob_data_copy"`. It is
  `superseded: true` only when the newer copy's payload CRC32 is valid; when
  that newer copy is damaged, the intact older copy reads `superseded: false`.
  A copy whose own payload fails CRC32 reads `completeness: "crc_mismatch"`,
  and that mismatch makes coverage `partial` even when the copy is superseded.

## Sources

The layout follows ESP-IDF's own implementation in `components/nvs_flash`:
`nvs_constants.h` (page states, entry states and offsets), `nvs_page.cpp`
(erased pages and interrupted writes), `nvs_types.cpp`
(`Item::checkHeaderConsistency`), `nvs_handle.hpp` (item types, including
`FLOAT` 0x24 and `DOUBLE` 0x28), and the
[NVS encryption documentation](https://docs.espressif.com/projects/esp-idf/en/latest/esp32/api-reference/storage/nvs_encryption.html).
ESP-IDF's offline `nvs_partition_tool/nvs_parser.py` labels page state 0 as
"Corrupted" and does not name 0xfffffff0; REA follows the firmware constants,
where 0 is `INVALID` and 0xfffffff0 is `CORRUPT`.
