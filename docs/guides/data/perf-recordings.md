# Linux perf recordings

`inspect_perf_data` / `inspect-perf-data` inventories one explicitly selected
Linux `perf.data` recording without a Linux host, a `perf` installation or the
recorded process. Use it to establish what a recording contains before relying
on it for process investigations.

```sh
rea inspect-perf-data ./perf.data --json
rea inspect-perf-data ./perf.data --max-events 500 --json > ./perf-inventory.json
```

```json
{
  "name": "inspect_perf_data",
  "arguments": {
    "path": "/artifacts/perf.data",
    "max_events": 500
  }
}
```

MCP paths must be absolute filesystem paths on the current host. CLI paths
resolve against the operator's working directory. Nothing outside the selected
file is read and `perf` is never executed: importing a recording does not
contact the recorded host, launch the recorded process, or replay its samples.

## Returned evidence

The inventory reports:

- the file header: `PERFILE2` magic, byte order, declared header extent and the
  writer's attribute entry stride;
- the attribute and data section extents the header declares, with a
  `within_file` flag so an out-of-range extent is visible rather than clamped;
- one row per event attribute group, in file order, with `type`, `config`,
  `sample_type`, `read_format`, the declared sample period or frequency, the
  `sample_freq` flag that says which unit applies, the attribute size and the
  event identifiers read from the entry's id array;
- typed diagnostics for a missing magic, a truncated or unsupported header, an
  out-of-range or overlapping attribute section, an unusable attribute stride,
  a truncated entry, or an id array that is not a whole number of in-file
  identifiers.

Both byte orders are accepted: the magic reads `PERFILE2` in the recording
host's order, and `file_header.byte_order` states which one was used. The two
header layouts `perf` writes are distinguished by
`file_header.feature_bitmap`.

For a truncated or unsupported header, the reader keeps each complete
stride, offset and size field that fits inside both the declared header and
the file. Missing fields are `null`. A recorded zero stays zero. The
`within_file` flag is true only when both fields are available and the
entire extent fits in the file. The reader does not follow these section
descriptors to decode events from an incomplete or unsupported header.

An empty section or one starting at or beyond the end of the file owns no
bytes in the recording. If either field exceeds `Number.MAX_SAFE_INTEGER`,
the inventory reports that field as `null`, retains the other field when
representable and marks coverage as partial. An empty id array contributes
exactly zero identifiers. A nonempty id array outside the file leaves the
identifier inventory incomplete. A disjoint data or feature payload leaves
readable attributes available unless the data endpoint is needed to locate
a missing feature descriptor table.

If `config`, `sample_period`, `sample_type` or `read_format` exceeds
`Number.MAX_SAFE_INTEGER`, the field is `null` and coverage is partial.
One `unsafe-attribute-value` diagnostic per affected event lists the field
names and their exact decimal values. The reader still inventories the
event's identifiers and continues to the next entry.

## Check sample coverage

Read `normalized_result.record_summary` alongside
`source_coverage.sample_records`. For example, the Linux 4.4
[Quipper lost-samples recording](https://github.com/google/perf_data_converter/blob/c0b68976ad9f66046b195354c3429ca4c561c9d1/src/quipper/testdata/perf.data.lost_samples-4.4)
produces this summary.

```json
{
  "records": 243,
  "samples": 191,
  "samples_with_time": 191,
  "min_time": "3325068166316",
  "max_time": "3325070377628",
  "lost_records": "0",
  "lost_samples": "2",
  "bytes_scanned": 15016
}
```

`records` counts framed records in the data section. `samples` counts
`PERF_RECORD_SAMPLE` entries. Keep `PERF_RECORD_LOST` (lost records) separate
from `PERF_RECORD_LOST_SAMPLES` (lost samples). A zero total cannot rule out
gaps. Sampling bias and data loss prevent inferring exact CPU time or
execution counts.

Time bounds and loss totals are decimal strings to retain integer precision.
The bounds are the smallest and largest raw `PERF_SAMPLE_TIME` values, even
when records arrive out of order. Compare them only within a known clock
domain. Both bounds are `null` when no timestamp was read. If the event list
is incomplete or the layouts disagree on the time field, the reader still
counts samples and reports `unknown-sample-layout` on encountering one.

The reader supports regular `PERFILE2` files in both byte orders. It skips
AUXTRACE and tracing payloads by their declared lengths. Truncated or
misaligned frames, unknown types, inline attribute changes and compressed
blocks stop the walk.
Check `bytes_scanned` for the trusted prefix. Coverage is `partial` when the
walk stops early or time layout is uncertain, and `counted` for a completed
walk. An unreadable data section yields `not-decoded` and a `null` summary.
A valid empty section yields zero counts.

The reader checks only the fields needed for these statistics. Callchains,
sampled addresses, feature payloads, module build identities and symbols
remain undecoded. The report does not attribute samples to functions.

## Identifier coverage

`summary.identifiers_present` is `false` when any entry's id array could not be
read as declared, so a smaller `summary.identifiers` is not mistaken for a
complete identifier inventory in that case. The same applies when the event
allowance stops the walk: the groups past the limit were never examined, so
their identifiers may be missing from the count. An identifier above
`Number.MAX_SAFE_INTEGER` stops its own extent and reports `unsafe-identifier`.

## Limits

The reader accepts recordings up to 64 MiB. If a lower file budget blocks a
recording within that range, retry with `--max-file-bytes` in the CLI or
`max_file_bytes` over MCP set to `details.limit.required_value`. For a larger
recording, `details.refusal.kind` is `fixed_ceiling`. Select a complete recording
within 64 MiB.

The reader admits up to 20,000 event attribute groups. A recording that
exceeds the event allowance reports `event-limit-reached` and
keeps the groups it already read. The identifier allowance applies across all
groups and defaults to 200,000. Increase it to at most 400,000 with
`--max-identifiers` in the CLI or `max_identifiers` over MCP. A result that reaches
this limit reports `identifier-inventory-truncated` with the effective allowance.
Either truncation sets `source_coverage.status` to `partial`.
