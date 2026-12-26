# MetaTrader compiled programs (EX4 and EX5)

`inspect-artifact` and `extract-artifact` recognize a MetaTrader 4 compiled
MQL4 program (`.ex4`, magic `EX-`) and a MetaTrader 5 compiled MQL5 program
(`.ex5`, magic `EX5`), under any file name. Both share one header and resource
table layout and report format `mql-program`.

REA reads the plaintext header and resource table offline. It reports the
program type, the build value, the `copyright`, `link` and `version`
properties, and where the code body and embedded resources are stored. It
does not decrypt, decompress, disassemble or decompile the body or the
resources, and it does not run the program.

```sh
rea inspect-artifact ./Expert.ex5 --json
rea extract-artifact ./Indicator.ex4 --json
```

MetaQuotes does not publish this layout. REA's reading was established from 28
`.ex4` programs (build value 2421) and 170 `.ex5` programs (builds 3802, 3808
and 6275), with the matching `.mq4` and `.mq5` sources. Fields whose meaning is
not established are reported raw rather than named.

## Program facts

Root `format_metadata` has kind `mql-program`:

| Field                   | Meaning                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- |
| `container`             | `ex4` or `ex5`, from the magic                                                                              |
| `program_type`          | From the type byte at offset 3; see below. An unobserved code is `unknown`                                  |
| `program_type_code`     | The type byte as stored                                                                                     |
| `build`                 | The u16 at offset 0x06                                                                                      |
| `properties`            | `copyright`, `link` and `version` slots, each with its `offset`, `state` and `text`                         |
| `body`                  | `offset` and `length` of the opaque span from 0x2E8 to the resource table, or to the end of the file        |
| `resource_count`        | Declared resource records                                                                                   |
| `resource_section`      | `offset` and `length` of the resource table and payloads, or null without resources                         |
| `unknown_header_fields` | Nonzero header values of unknown meaning, with their `offset`, `width` and `value`; omitted fields are zero |

Type codes 1, 2 and 4 are `script`, `expert` and `indicator` in both
containers. Code 3 is `library` in EX4; no EX5 library was examined, so code 3
in EX5 is `unknown`.

For EX5, `build` matched the build of the MetaTrader 5 terminal that compiled
the samples. For EX4 it was 2421 while the MetaTrader 4 terminal reported build
1476, so its meaning there is not established.

`copyright` and `link` are 256-byte UTF-16LE slots at 0xA8 and 0x1A8;
`version` is a 64-byte slot at 0x2A8. The header blocks at 0x20 to 0x2F and
0x78 to 0xA7 are opaque and are not reported.

Check `properties.version.state` when `text` is `null`. A slot starting
with a zero code unit is `empty`. Ill-formed UTF-16LE before the first
zero code unit gives `malformed`. Both can occur with `complete` inventory
coverage.

| Bytes starting at 0x2A8 | `state`     | `text` |
| ----------------------- | ----------- | ------ |
| `00 00`                 | `empty`     | `null` |
| `00 d8 00 00`           | `malformed` | `null` |
| `31 00 00 00 00 d8`     | `declared`  | `"1"`  |

In the last example, the unpaired surrogate comes after the terminator.
REA stops at the terminator or the end of the slot, whichever comes first.

`#property description`, inputs, function names and other source facts are not
in the readable header. Recovering them would require decrypting the body,
which REA does not do.

## Stored ranges

Inventory lists a nonempty body as `body.stored` and each resource payload as
`resources/NNNN.stored`, in table order. Each entry carries kind
`mql-program-entry` metadata:

| Field           | Meaning                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------- |
| `role`          | `body` or `resource`                                                                     |
| `table_index`   | Position in the resource table; null for the body                                        |
| `name`          | Resource name as declared, such as `res\Close.bmp`; null for the body or when ill-formed |
| `resource_kind` | Record field 0x0C; 2 for every bitmap observed                                           |
| `record_index`  | Record field 0x10; its ordering is unknown                                               |
| `unpacked_size` | Declared size before the stored encoding                                                 |

`compare-artifacts` compares each resource's `name`, `resource_kind`,
`record_index` and `unpacked_size`, which the resource table declares outside
the stored payload, so a changed declaration is reported even when the payload
bytes match. The body declares nothing beyond its bytes.

`extract-artifact` writes exactly the stored byte count from record offset
0x08 for each resource. REA reports `unpacked_size` from offset 0x04
independently, without requiring it to exceed the stored count. The encoding
is unknown. Use the `.stored` file to examine the payload as stored.

### Match extracted files to resource records

Use `table_index` to match a stored file to its resource record. Two
records can declare the same name, and `record_index` can differ from
their position in the table. For example, an EX5 program can contain
these two records:

| `name`     | `table_index` | `record_index` | Extracted path          |
| ---------- | ------------- | -------------- | ----------------------- |
| `icon.bmp` | 0             | 1              | `resources/0000.stored` |
| `icon.bmp` | 1             | 0              | `resources/0001.stored` |

If the first record points beyond the payload area but the section
itself fits, the second file keeps its path. Extraction can succeed
with only `resources/0001.stored` in that directory. The root still
reports `resource_count: 2` and coverage becomes `unknown`. Check
`limitations` for the omitted record before counting usable resources.

## Failures and limitations

Check `resource_count` before interpreting a resource table offset. With a
zero count, REA reports `resource_section: null` and treats all bytes after
the header as the body. A nonzero table offset or section size in this case
adds a limitation. For example, an offset of 0x20 with zero resources leaves
the body available, while the same offset with one resource fails because
the table would start inside the header.

REA refuses a file shorter than the 0x2E8-byte header. A file that ends inside
the three-byte magic is reported as `truncated` with the available and
required header byte counts, and no container is named. For a nonempty
resource table, check `details.field` to interpret a size failure:

- `resource_table` means the file ends before all records fit. The offset
  points to the start of the table.
- `resource_section` means the table fits but the file ends before the
  declared section does. The offset points to the size field at 0x1C.
- `resource_section_bytes` means the declared section ends before the file
  does. REA reports this as `malformed`.

The first two failures are `truncated`. In both, `available_bytes` is the
whole file length and `required_bytes` is the file length needed to reach
that boundary. For example, a 172-byte section starting at offset 761
requires 933 file bytes. If only 932 are available, obtain the complete
file before retrying.

When the section fits but an individual payload extends past the file,
REA omits that payload, records a limitation and reports `unknown` coverage.
A program declaring more than 65,536 resources is refused at
the fixed MQL program resource record allowance; see
[analysis settings, limits, and recovery](../../reference/limits-and-recovery.md).

For the gap scan only, REA rounds each resource length up to a multiple of
16 bytes, capped at the file end. A five-byte payload therefore occupies a
16-byte slot when space permits, but its `.stored` file contains five bytes.
REA checks both the bytes outside these slots and the slot padding between
each stored payload and its slot end, except where another payload covers
that padding.
Observed non-NUL bytes leave coverage unknown, with their count and first
offset reported for each of the two places. NUL bytes add no limitation.
This is REA's coverage policy;
the sampled layout does not establish the meaning of all zero-filled gaps.
REA also charges the declared body and resource stored lengths together
against `artifact_limits.expanded_bytes` before building entries; exceeding it
refuses the inspection even when no gap scan is needed. The optional gap scan
then uses the selected allowance, or the file-size-derived allowance when the
limit is omitted, as its own byte budget and reads bounded chunks. Unchecked
bytes leave coverage unknown without refusing the file or changing the stored
members.
