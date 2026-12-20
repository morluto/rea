# Windows Prefetch files

REA inventories Windows Prefetch (`.pf`) files through `inspect-artifact` /
`inspect_artifact`. Parsing is static, needs no Windows host, and never touches a
live endpoint.

```sh
rea inspect-artifact ./GOOGLE.EXE-1A2B3C4D.pf --json
```

For MCP, open the file with `open_binary`, then call `inspect_artifact`.

## Delivery budget

`inspect_artifact` is an agent-budget operation. With `detail` omitted, the
CLI returns complete Evidence inline when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget).
Larger results include `delivery` information and a summary when the summary
fits. The summary keeps the Prefetch header fields in `root_format_metadata`;
check `delivery.retained` to see whether the complete Evidence was saved. When
`delivery.next` is present, follow it to page the saved result with
`rea inspect-analysis-view`. To save the complete result in a bundle, pass
`--detail summary --evidence_output PATH`. `--detail complete` returns every
recorded field inline.

On MCP, a session that retains Evidence and offers `inspect_analysis_view`
returns the summary above the budget; other sessions receive complete Evidence
within the transport limit. If the summary is withheld, the
`resource_constraint` error carries the paging call at
`details.reported_limits.agent_budget.next`. `detail: "summary"` retains the
complete Evidence and returns its summary; `detail: "complete"` requests
inline Evidence. Use `parent_evidence_id` with `inspect_analysis_view` kind
`inventory` for occurrences and artifacts, or kind `evidence-json` for the
complete record.

## Recognition

An uncompressed Prefetch file starts with a little-endian version DWORD and the
four-byte `SCCA` signature. Recognition reads that prefix only, so the file name
does not matter. A compressed container replaces the whole header with `MAM` at
offset 0. If a fourth byte is present, it must be `0x04` (8-byte header)
or `0x84` (12-byte header including a checksum). A file containing only the
three `MAM` bytes is also recognized: `inspect-artifact --json` reports
`windows-prefetch` with `details.failure_kind: "truncated"`,
`details.field: "mam_header"` and `details.required_bytes: 8`. The missing
version byte is an incomplete header, not an unknown container.

For example, an 8-byte file starting with `MAM` and `0x84` returns
`details.failure_kind: "truncated"` with `details.field: "mam_header"` and
`details.required_bytes: 12`. The same length with `0x04` gives a complete
header. Both forms of complete header return `unsupported` because REA
does not decode compressed Prefetch files. Use an uncompressed capture
to inspect the Prefetch fields.

### Check the common header before the version

For an uncompressed capture, REA checks that the 84-byte common header
fits before deciding whether it supports the recorded version. For example,
a v26 file with the `SCCA` signature and 83 captured bytes reports
`details.failure_kind: "truncated"` for `common_header`, with 84 bytes
required. At 84 bytes the same v26 header reports `unsupported` for
`version`. Recovering the missing byte resolves the header length only.

A v23 capture at that same 84-byte boundary can already report the
executable name and hash while `run_count` and `run_time_slots` remain null.

## What the header reports

For the v17 and v23 generations this reader reports:

- `executable_name`, with the recorded spelling, and `executable_path_hash`,
  the four-byte field at offset `0x4c` as eight lowercase hexadecimal digits;
- the recorded run count, which sits at the generation's own offset (0x90 for
  v17, 0x98 for v23), and whether the capture contains all eight bytes of
  the last-run FILETIME slot (0x78 for v17, 0x80 for v23);
- the declared file size, kept beside the observed size so a truncated or padded
  capture is visible.

### Compare the header with the capture name

For example, run `rea inspect-artifact OTHER.EXE-12345678.pf --detail complete --json`
on a v23 capture that stores `Tool.EXE` at offset 16 and `bc 0a 00 00`
at offset `0x4c`. The root occurrence's `format_metadata` reports
`executable_name: "Tool.EXE"` and `executable_path_hash: "00000abc"`.
Both fields come from the header even when the file name suggests a
different executable and hash.

Use `subject.identity.sha256` to compare the captures themselves.
Two 512-byte captures differing only in their final byte have the same
Prefetch header fields but different whole-file digests.

### Locate a malformed executable name

If `inspect-artifact` reports `failure_kind: "malformed"` for
`field: "executable_name"`, `offset: 16` points to the start of the
60-byte field. The invalid UTF-16LE code unit can occur later. Read
two bytes at a time from offset 16 up to the first zero code unit or
the end of the field.

For example, these v23 captures differ only in where the name ends.

| Bytes from offset 16      | Result                                                        |
| ------------------------- | ------------------------------------------------------------- |
| `41 00 42 00 00 00 00 dc` | `AB`. The reader stops before the unpaired surrogate.         |
| `41 00 42 00 00 dc 00 00` | Inspection fails. The unpaired surrogate starts at offset 20. |
| `00 00 42 00 00 00 00 dc` | `executable_name: null`. The first code unit ends the name.   |

A leading U+FEFF also belongs to the recorded name. Check for it when
two names look identical but compare differently.

### Check the declared size before interpreting a run count

Compare `declared_file_bytes` with `file_bytes` in the root occurrence's
`format_metadata`. Inventory coverage can be `complete` for
`container-entries` even when those sizes disagree. The reader uses the
captured bytes to read the count.

For example, a 156-byte v23 capture with `0c 00 00 00` at offset `0x98`
reports `run_count: 12` in both of these cases.

- With `declared_file_bytes: 128`, the count lies entirely beyond the
  declared end. Verify the source before attributing those bytes to the
  Prefetch record.
- With `declared_file_bytes: 512`, the count lies inside the declared
  file, but 356 declared bytes are missing from the capture.

### Distinguish a missing field from a recorded zero

Read `run_time_slots` and `run_count` separately in the root occurrence's
`format_metadata`. For example, consider a v23 file declaring 156 bytes
with zeros in both fields. At 135 captured bytes, both results are `null`.
At 136 bytes, `run_time_slots` becomes `1` even though the FILETIME bytes
are all zero. At 156 bytes, `run_count` becomes `0`.

Use the slot count to check whether the timestamp field survived capture.
It cannot establish a valid last-run time. If the run count is `null`,
obtain the missing bytes before reporting a total.

## What stays unknown

The last-run timestamp value, the volumes and the read-ahead file list are not
decoded, and the inventory says so in its limitation instead of reporting empty
values. A run count records how often the system prefetched the program; it does
not establish that a user intended to run it or that the program completed.
Windows 8/8.1 v26 files keep the uncompressed generation DWORD plus `SCCA`
layout; MAM wrapping was introduced with v30/31 on Windows 10+, so those
generations arrive as MAM containers rather than as this prefix. Generations the
reader does not parse are identified from the prefix and then refused, without
being decoded.

## Limits

- The header reader requests at most 156 bytes. The observed file size comes
  from the verified source, and inventory provenance still covers the whole
  file.
- One occurrence is reported: the root. The references this reader does not
  decode are not materialized as inventory entries.
