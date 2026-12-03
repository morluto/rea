# MetaTrader 5 compiled programs (EX5)

`inspect-artifact` and `extract-artifact` recognize a MetaTrader 5 compiled
MQL5 program (`.ex5`, or the same bytes under any name) by its `EX5` magic.

REA reads the plaintext header and resource table offline. It reports the
program type, the compiler build, the `copyright`, `link` and `version`
properties, and where the code body and embedded resources are stored. It
does not decrypt, decompress, disassemble or decompile the body or the
resources, and it does not run the program.

```sh
rea inspect-artifact ./Expert.ex5 --json
rea extract-artifact ./Expert.ex5 --json
```

MetaQuotes does not publish the EX5 layout. REA's reading was established from
170 programs compiled by MetaEditor builds 3802, 3808 and 6275, with the
matching `.mq5` sources. Fields whose meaning is not established are reported
raw rather than named.

## Program facts

Root `format_metadata` has kind `mql5-ex5`:

| Field                   | Meaning                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- |
| `program_type`          | `script`, `expert` or `indicator` from the type byte at offset 3; another code is `unknown`                 |
| `program_type_code`     | The type byte as stored                                                                                     |
| `compiler_build`        | MetaEditor compiler build at offset 0x06                                                                    |
| `properties`            | `copyright`, `link` and `version` slots, each with its `offset`, `state` and `text`                         |
| `body`                  | `offset` and `length` of the opaque span from 0x3A8 to the resource table, or to the end of the file        |
| `resource_count`        | Declared resource records                                                                                   |
| `resource_section`      | `offset` and `length` of the resource table and payloads, or null without resources                         |
| `unknown_header_fields` | Nonzero header values of unknown meaning, with their `offset`, `width` and `value`; omitted fields are zero |

A property slot's `state` is `declared`, `empty` when the program did not
declare it, or `malformed` when the slot is not well-formed UTF-16LE; `text` is
null unless the state is `declared`. The header blocks at 0x20 to 0x2F and
0x78 to 0xA7 are opaque and are not reported.

`#property description`, inputs, function names and other source facts are not
in the readable header. Recovering them would require decrypting the body,
which REA does not do.

## Stored ranges

Inventory lists the body as `body.stored` and each resource payload as
`resources/NNNN.stored`, in table order. Each entry carries kind
`mql5-ex5-entry` metadata:

| Field           | Meaning                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------- |
| `role`          | `body` or `resource`                                                                     |
| `table_index`   | Position in the resource table; null for the body                                        |
| `name`          | Resource name as declared, such as `res\Close.bmp`; null for the body or when ill-formed |
| `resource_kind` | Record field 0x0C; 2 for every bitmap observed                                           |
| `record_index`  | Record field 0x10; its ordering is unknown                                               |
| `unpacked_size` | Declared size before the stored encoding                                                 |

`extract-artifact` writes the stored bytes unchanged. A resource payload is not
the original file: its stored size is smaller than `unpacked_size` and its
encoding is unknown, so it is named `.stored` rather than after the resource.

## Failures and limitations

A file shorter than the 0x3A8-byte header, or a resource table that starts
inside the header, ends past the file, or whose declared section does not end
at the end of the file, is refused with its offset and field. A payload range
that ends past the file is omitted and reported as a limitation, and coverage
becomes `unknown`. A program declaring more than 65,536 resources is refused at
the fixed MQL5 EX5 resource record allowance; see
[analysis settings, limits, and recovery](../../reference/limits-and-recovery.md).

EX4 (MetaTrader 4) programs are not recognized.
