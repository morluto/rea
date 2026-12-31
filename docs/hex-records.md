# Intel HEX and S-record images

REA inventories Intel HEX (I8HEX, I16HEX, I32HEX) and Motorola S-record (S19,
S28, S37) programming files through `inspect-artifact` / `inspect_artifact`, and
materializes their decoded bytes through `extract-artifact` /
`extract_artifact`. Decoding is static and needs no external tool.

```sh
rea inspect-artifact ./firmware.hex --json
rea inspect-artifact ./firmware.s37 --detail summary --evidence_output evidence.json --json
rea extract-artifact ./firmware.hex --json
```

For MCP, open the file with `open_binary`, then call `inspect_artifact`.
`extract_artifact` returns a fresh `output_root` containing one raw file per
region.

## Delivery

`inspect_artifact` follows the shared
[agent result budget and delivery rules](reference/limits-and-recovery.md#agent-result-budget).
The retained summary's `normalized_result.parent_evidence_id` works with the
`inventory` view for selected regions. On the CLI, `--detail summary` requires
`--evidence_output PATH`.

## Recognition

A file is recognized only when its first line, starting at byte 0, is a fully
valid record: correct start character, hex digits, byte count, checksum, known
record type and fixed length. The file name does not matter. A byte-order mark,
a leading blank line or an invalid first record prevents recognition as
`intel-hex` or `srec`. REA never searches later lines for a valid first record.

If no other format matches, `inspect-artifact --json` reports
`code: "target_unavailable"` and `details.constraint: "file_format_rejected"`.
Check `details.leading_bytes` for a newline before the first record.
For example, `0a3a` starts with LF followed by the Intel HEX colon, and
`0a53` starts with LF followed by the S-record marker. After a valid first
record, blank lines contribute to `line_count` but leave `record_count`
unchanged.

On MCP, `open_binary` can select a file with a
valid first record even if a later record is incomplete. Inspection and
extraction then fail on the newly selected file.

## Regions and metadata

Each inventory entry is one address-contiguous region of decoded bytes, named
`0x<start>-0x<end>.bin` with an inclusive end address of eight lowercase hex
digits, for example `0x08000000-0x0800001f.bin`. Regions are listed in ascending
address order. Out-of-order records are sorted into regions; gaps separate
regions and are never filled.

Region `format_metadata` (`hex-record-region`) records `start_address`,
`end_address`, `length`, `record_count`, and `first_line`/`last_line`: the
1-based line span of the contributing data records. `compare_artifacts`
compares none of these fields: a region's name encodes its start and end
addresses, its length follows from them, and record and line counts are
layout.

Use the address range to identify a region's bytes. Its source line span
can include records that belong to other regions. For example, save these
four Intel HEX records in order.

```text
:0100100041AE
:01002000439C
:0100110042AC
:00000001FF
```

The region at `0x10` has `first_line: 1`, `last_line: 3` and
`record_count: 2`. Extracting `0x00000010-0x00000011.bin` gives the bytes
`41 42` from lines 1 and 3. Line 2 contributes `43` to a separate region
at `0x20`. Copying lines 1 through 3 would include both regions.

Root `format_metadata` (`hex-records`) records:

| Field                                             | Meaning                                                                           |
| ------------------------------------------------- | --------------------------------------------------------------------------------- |
| `encoding`, `variant`                             | `intel-hex` or `srec`; the variant derived from the record types seen, or `mixed` |
| `line_count`, `record_count`, `data_record_count` | Lines in the file, then records and data records up to the termination record     |
| `data_bytes`, `duplicate_bytes`, `region_count`   | Unique decoded bytes, bytes rewritten with identical values, and regions          |
| `lowest_address`, `highest_address`               | Address bounds of the decoded bytes, or `null` without data                       |
| `termination`                                     | Whether Intel `01` or S-record `S7`/`S8`/`S9` was present                         |
| `start_address`, `start_address_record`           | The Intel `05` EIP or the `S7`/`S8`/`S9` address, with its record type            |
| `start_segment_cs`, `start_segment_ip`            | The Intel `03` CS:IP pair                                                         |
| `header_hex`, `header_text`                       | S-record `S0` data as hex, and as text only when every byte is printable ASCII    |
| `declared_data_record_count`                      | The last `S5`/`S6` count, validated against preceding data records                |

`variant` is `null` for an S-record file in which no data or termination
record establishes an address width. Start addresses are declared facts, not
proven entry points.

### Diagnose an empty extraction

Check `region_count` before looking for files under `output_root`. A
nonzero `data_record_count` can still produce an empty directory.
For example, this Intel HEX input contains one zero-length data record.

```text
:00001000F0
:00000001FF
```

Inspection reports `data_record_count: 1`, `data_bytes: 0` and
`region_count: 0`. Both address bounds are null. Extraction succeeds
without writing a file. Replacing line 1 with `:0100100041AE` keeps
the record count unchanged but writes one byte (`41`) at address
`0x10`, giving extraction one region to write.

### Distinguish an Intel EOF offset from a start address

In this Intel HEX file, both records have offset `1234`. Only the data
record uses it to place a byte.

```text
:01123400A514
:00123401B9
```

REA lists `0x00001234-0x00001234.bin` and reports `termination: "present"`
with `start_address: null`. Replacing the second line with `:00000001FF`
gives the same result.

Insert `:0400000512345678E3` before the EOF record and `start_address`
becomes 305419896 (`0x12345678`). The single region stays at `0x1234`.
Check the region bounds before looking for code at a declared start
address.

### Counting records across a 32-bit wrap

Use the root `data_record_count` to count source data records. A single
I32HEX record can contribute to two regions. Save these lines as `wrap.hex`
and run `rea inspect-artifact wrap.hex --detail complete --json`.

```text
:02000004FFFFFC
:04FFFE0041424344F5
:00000001FF
```

Line 2 writes `41 42` at `0xfffffffe` and wraps to write `43 44` at zero.
Both regions report `record_count: 1` and point to line 2. Summing their
counts would double-count the only data record. The root reports
`data_record_count: 1`, `data_bytes: 4` and `region_count: 2`.
Concatenating the extracted files in address order would put `43 44` first.

### Check an S5 count when records repeat

Count every preceding data record when diagnosing an S5 mismatch.
For example, both S1 records below write `41` at address `0x10`.

```text
S104001041AA
S104001041AA
S5030002FA
S9030000FC
```

The inventory reports `data_record_count: 2` and
`declared_data_record_count: 2`, but `data_bytes: 1` and
`duplicate_bytes: 1`. The single region contains just one byte.
Replacing line 3 with `S5030001FB` gives a valid checksum but declares
only one record. Inspection then fails at line 3 even though the
address range and data values are unchanged.

## Facts, limitations and failures

| Situation                                                                                   | Outcome                                                                                    |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Gaps between regions                                                                        | Separate regions; never zero-filled                                                        |
| Out-of-order records                                                                        | Sorted into regions                                                                        |
| An address written twice with the same value                                                | Accepted and counted in `duplicate_bytes`                                                  |
| An address written twice with different values                                              | Fails, naming the address and the line spans of both writes                                |
| File ends inside a later record header or before all declared bytes, without a newline      | `truncated` with the line number                                                           |
| The same short record ends with LF or CRLF                                                  | `malformed` with the line number                                                           |
| Checksum mismatch, extra hex digits or a non-hex character                                  | `malformed` with the line number and reason                                                |
| Line longer than 521 (Intel) or 514 (S-record) characters, excluding the line ending        | Fails before the line is decoded                                                           |
| Intel type `06` or higher, `S4`, wrong fixed length for Intel `01`–`05` or `S5`–`S9`        | Fails                                                                                      |
| Intel `01` or `S7`–`S9` entirely absent                                                     | Regions are returned with unknown coverage                                                 |
| Content on a line after the termination record                                              | Regions are returned with unknown coverage and a limitation naming the first such line     |
| Extra characters on the same line as the termination record                                 | Fails, as for any other record                                                             |
| A second `S0` before the termination record                                                 | Fails                                                                                      |
| Blank lines after the first record                                                          | Accepted, also after the termination record                                                |
| `S5`/`S6` count different from the preceding data records                                   | Fails                                                                                      |
| Data records after the final `S5`/`S6` count                                                | Regions are retained and a limitation identifies the count that does not cover all records |
| Termination type not matching the data address width                                        | Reported as a limitation; the declared fact is kept                                        |
| Conflicting repeated `03`/`05` start records                                                | Fails; identical repeats are allowed                                                       |
| Intel data under an extended linear address (type `04`) that crosses `0xFFFF` in its offset | Continues linearly and wraps to address zero only at the 32-bit limit                      |
| Other Intel data records whose 16-bit offset wraps past `0xFFFF`                            | Fails: producers disagree on whether the address wraps or continues linearly               |
| I16HEX data above `0xFFFFF`, or data crossing the S1/S2/S3 address width                    | Fails                                                                                      |

Lowercase hex, LF and CRLF line endings, and trailing spaces or tabs are
accepted. Up to the termination record, a CR not followed by LF is an invalid character. Failures apply to
the whole file and return no partial regions.

### Content after the termination record

The termination record ends the image, as it does for GNU `objcopy`. Some
vendor files keep leftovers of a longer, overwritten export on the lines after
it. REA does not read those lines as records, whether or not they look like
records. Two joined HEX files therefore return the regions of the first image
only. If the limitation names a line that starts a second image, split the file
there and inspect both parts.

If the first of two joined files has no final newline, the second one starts on
the line of the termination record, and REA refuses the file. Add the missing
newline first.

### Missing termination or a cut record

After a valid first record, check whether the file ends between records or
inside one. For example, an Intel HEX file containing only the data record
`:0100000001FE` returns one region with `termination: "absent"` and unknown
coverage. Appending a second line changes the result:

- `:00000001FF` completes the image even without a final newline.
- `:00000001F` at end of file is missing a checksum digit. Inspection fails
  with `details.failure_kind: "truncated"`.
- The same short line followed by LF or CRLF fails as `malformed`.

Both failures identify line 2 and return no regions. Obtain the complete
export before retrying. Adding a newline cannot restore a missing digit.
A damaged byte count can also make a record look short. Do not remove or
pad the last line.

## Limits

The file must be at most 128 MiB. Every data byte needs two hex digits, so the
decoder reserves at most half the file size for decoded bytes before reading,
and stores only written addresses. The decoder retains at most 65,536
address-discontiguous record runs before merging them into regions. A run is a
sequence of consecutive records whose addresses continue each other. Both are
fixed resource bounds, not format limits, and fail as limits (`file-size` and
`capacity`) with no runtime override. The line-length limits are
the one-byte record count: Intel HEX allows 255 data bytes, while S-record
counts include address and checksum bytes.

Decoded regions are cached only for the reader's lifetime. Each open checks
its admitted carrier identity again. Region streams copy at most 64 KiB per
chunk, so consumers cannot mutate cached bytes and opening a large region does
not copy it in full. Caller cancellation keeps its exact reason, and closing
the reader waits for active region streams to close.

## Analyzing a region

Use `extract_artifact` to write the selected region. The region address locates
its first byte, which may be data. A start record declares an execution
address for the file. Check whether it falls in the selected region and
whether it points to code. For suspected code, run
[`inspect_firmware_architecture_candidates`](guides/firmware/firmware-architecture-candidates.md)
on the extracted file. The scan can leave the CPU unknown. Confirm the CPU,
byte order and runtime address against the device or build information
before using `open_binary`.

The default [raw-binary mapping](providers/raw-binary.md) places file offset
zero at `entry_point` and starts analysis there. Use it only when code starts
at that offset and you know its entry address. Each region opens separately,
so references between regions remain unresolved.

For [Cortex-M](providers/raw-binary.md#arm-m-profile-images), set
`architecture` to `arm`, choose the matching `architecture_variant` and set
`base_address` to the runtime address of the first byte. Omit `entry_point`
to derive Reset from the vector table. Supply `vector_table_address` if the
table starts after a header. For a known code entry, supply its even address
as `entry_point` instead.

The proposal for a caller-selected Ghidra language and a separate load base
outside ARM M-profile images remains open in
[#4246](https://github.com/morluto/rea/issues/4246).

## Static analysis across Intel HEX regions

Use the original inventory for addresses, checksums, line spans and extraction.
For a Cortex-M question that spans regions, `inspect_artifact` can suggest an
optional `open_binary` selection for Ghidra on Linux or macOS. The hint
requires complete inventory coverage through Intel EOF, at least two decoded
regions, a region with room for an aligned vector prefix, and inventory facts
that rule out extended-segment data addressing. A type `03` start declaration
alone does not change data addresses. The hint also covers files whose only
non-data records are that declaration and EOF. Admission checks the actual
addressing records even when the inventory cannot settle the question.

Take the Cortex-M variant from the device's chip, or ask the caller which device
the file is for. If the vector table address is unknown, the hint names up to
three region starts to try. REA refuses an address whose Reset word does not lead
to an instruction in the file. With the caller's choice of Ghidra, use the
[Intel HEX program selection](providers/raw-binary.md#intel-hex-programs)
on the original file. Use the unhinted archive view for S-records, incomplete
HEX files, and questions about the original manifest or decoded data alone.

## Verification

Fixtures with computed checksums cover supported record types, checksums,
termination, address gaps and overlaps, resource refusals, inventory, extraction
and reader lifecycle. CLI and stdio MCP tests exercise the same artifact
provider and advertised schemas, including retained Evidence views.

GNU objcopy 2.40 output was also checked on Linux: the system `true` ELF was
converted to Intel HEX and S-record, with additional address-rebased I32HEX
and S37 cases. Each yielded 13 regions. A 19,124,817-byte Intel HEX conversion
of the system Python 3.11 ELF yielded 11 regions containing 6,799,261 decoded
bytes. Public CLI inspection and extraction matched GNU BFD address ranges
and independently exported section bytes. Adjacent GNU sections were joined
without filling address gaps. These are real producer outputs from system
applications, not vendor-firmware or target-execution verification; srec_cat
and other producers remain unverified. No general speedup is claimed.
