# Unix ar archives

Use `rea inspect-artifact libexample.a --json` or MCP `inspect_artifact` to
inventory a local Unix ar archive. Recognition uses the archive signature.
Debian packages keep their dedicated inspection route.

The inventory records member names, byte ranges and the mode, owner IDs and
modification time recorded in the header. Member `mtime` values are signed
seconds since the Unix epoch; negative values retain dates before 1970. GNU
name-table references and BSD inline names are supported. Microsoft `.lib`
archives, including import libraries, keep long names in the same `//` table
as NUL-terminated strings. The table can end in `00` or in `00 0a` when
`llvm-lib` includes a newline pad in the table size.
When `lib.exe` records an absolute object path, REA lists the member under
its last component, as `llvm-ar x` writes it, and `format_metadata.source_path`
keeps the recorded name. For example, `C:/Debug/decode.obj` and
`D:/Release/decode.obj` both become `decode.obj`. Extract them separately.

For relative names, compare the full `logical_path` before selecting members.
`Debug/decode.obj` and `Release/decode.obj` extract together into separate
directories. In contrast, `./Debug/decode.obj` and `Debug/decode.obj`
collide because REA removes the leading `./`.

Symbol tables are counted
separately, including both Microsoft linker members and the optional Arm64EC
symbol index where LLVM reads it: after the linker members and any long-name
table. An Arm64EC index anywhere else is read as an ordinary member named
`/<ECSYMBOLS>/`, as `llvm-ar t` lists one placed after an ordinary member. That
name has no safe path, so coverage is unknown and later members are still
listed.

For GNU thin archives, find occurrences with `format_metadata.external: true`.
Their logical paths use `external/N`, where `N` counts headers from one,
including symbol and name tables. For example, the first external member
after a single name table has path `external/2`. Read `format_metadata.source_path`
and `format_metadata.member_bytes` for the recorded path and size. The
occurrence's `declared_size` and `source_location` are both `null` because the
archive holds no payload for that member.

REA does not open referenced files. Flattened GNU thin archives also retain
the nested member offset in `nested_member_offset`, without opening the nested
archive.

Use `rea extract-artifact libexample.a --output-root /absolute/output --json`
or MCP `extract_artifact` to materialize stored members from a regular archive.
Use the occurrence IDs from inventory to select individual files. Symbol and
name tables remain archive metadata. A thin archive can be inventoried, and
extraction refuses it because its members refer to files outside the archive.

## Diagnose an unresolved long name

A member named `/0` takes its name from byte zero of the `//` table.
Check the bytes **inside** the table's declared size. For example, given
a single name `tensorflow_framework.2.dll`, each of these endings after
the last letter lets `inspect-artifact` list the member.

| Ending  | Interpretation                     |
| ------- | ---------------------------------- |
| `00`    | Microsoft NUL terminator           |
| `00 0a` | NUL terminator followed by padding |
| `2f 0a` | GNU slash and newline terminator   |

With only `0a` after the name, the same archive reports `unknown` coverage
and omits the member. Check `limitations` for the unreadable name before
concluding the archive contains no object files.

## Locate a BSD member with an inline name

Use the occurrence's `source_location` to read the object bytes. For a BSD
member, the size field in the archive header includes the inline name,
whereas `format_metadata.member_bytes` counts the payload alone.

For example, a member at header offset 8 with name field `#1/12` and size
15 stores 12 name bytes after its 60-byte header. Even if the name is
`decode.o` followed by four NULs, all 12 bytes belong to the name field.
The object starts at offset 80 and extraction writes three bytes. The
alignment byte at offset 83 lies outside the object. The next header starts
at offset 84.

## Extract members with the same name

Two ordinary members can have identical `logical_path` and `source_path`
values. Complete inventory coverage still allows a path collision during
extraction. For example, if two `decode.o` members each store two bytes,
their `format_metadata.header_offset` values can be 8 and 70. The payloads
start at `source_location.offset` 68 and 130, respectively.

Run `rea inspect-artifact libexample.a --detail complete --json` and find
the two occurrences in the inventory substep. Set `first_id` and `second_id`
to their respective `occurrence_id` values. Extract each into a fresh
directory. Passing both IDs to one call still selects the same output path
twice.

```sh
rea extract-artifact libexample.a --occurrence-id "$first_id" --output-root "$PWD/first" --json
rea extract-artifact libexample.a --occurrence-id "$second_id" --output-root "$PWD/second" --json
```

## Delivery

`inspect_artifact` and `extract_artifact` are agent-budget operations. With
`detail` omitted, the CLI returns complete Evidence inline when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget)
(32,768 bytes by default). Larger results include `delivery` information and
a summary when the summary fits. The summary leaves out occurrence IDs and
the list of written files. Check `delivery.retained` to see whether the
complete Evidence was saved. When `delivery.next` is present, use it to page
the saved result with `rea inspect-analysis-view`. To save the complete
result in a bundle, pass `--detail summary --evidence_output PATH`. To
return it all inline, pass `--detail complete`. Extraction writes the
selected files before returning. If the CLI cannot save enough Evidence to
recover an over-budget extraction result, it returns the complete record
inline so the written files remain accounted for.

On MCP, a session that retains Evidence and offers `inspect_analysis_view`
returns a summary above the budget; other sessions receive complete Evidence
within the transport limit. If the summary is withheld, the
`resource_constraint` error carries the paging call at
`details.reported_limits.agent_budget.next`. `detail: "summary"` retains the
complete Evidence and returns its summary. `detail: "complete"` requests
inline Evidence. Page retained inventory with `inspect_analysis_view` kind
`inventory`, selecting exact paths or IDs, path globs, fields and size order;
page the written-file list with kind `artifact-extraction`.

## Incomplete members and reader limits

A malformed or truncated member leaves earlier observations available with
unknown coverage. Blank or malformed permissions remain unknown, including
whether a member is executable.

A short member header fails inspection even when earlier members were
readable. When the partial inventory is inline, read those members in
`details.partial_observation.normalized_result.occurrences`. A budgeted
summary omits the members. Follow `details.partial_observation_delivery.next`
when present, or repeat the CLI inspection with `--detail complete`.

For example, if a complete member ends at byte offset 70 and only six bytes
of the next header remain, `details` reports
`failure_kind: "truncated"`, `field: "header"`, `offset: 70`,
`available_bytes: 6` and `required_bytes: 60`. These byte counts describe
that header alone. Obtain the complete archive before retrying. Raising
`header_count` cannot supply the missing bytes.

Reader admission uses `artifact_limits.ar`: `header_count` (100,000 by default,
including symbol and name-table headers), `name_bytes` (4 KiB per extended name),
`name_table_bytes` (4 MiB per GNU table), and `retained_name_bytes` (8 MiB for
source names and logical paths, including repeated references). The session
setting `artifact.member_count`, changed with `update_analysis_settings`, backs
`header_count` unless the call explicitly selects it.

A limit failure retains earlier observations and names the effective control
and required increase. Retry the same complete archive with the named
`artifact_limits.ar` field raised; paging does not raise reader admission.

```sh
rea inspect-artifact libexample.a --artifact-limits '{"ar":{"header_count":200000}}' --json
```

Microsoft long names follow the [PE/COFF archive format](https://learn.microsoft.com/en-us/windows/win32/debug/pe-format#longnames-member).
GNU thin nested-member references follow the [Binutils archive reader](https://gnu.googlesource.com/binutils-gdb/+/afbe444945daaf102c438da2e513109e6a6a5907/bfd/archive.c).
