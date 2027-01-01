# Offline Windows event log inventory

`inspect_evtx_archive` / `rea inspect-evtx-archive` reads one local Windows
Event Log (`.evtx`) file and lists its records. It never contacts a live Event
Log service, boots the source system, or executes event-provided content.

`rea inspect-artifact ./capture.data` recognizes the complete `ElfFile` signature
and recommends `inspect_evtx_archive`, regardless of the filename. A file of 4 to
7 bytes that ends inside the signature, starting `ElfF`, is also recognized.
Recognition names the format; the dedicated reader reports malformed or
incomplete structure.

## Find every log behind one directory suggestion

If a directory contains two logs, `next_probes` lists `inspect_evtx_archive`
once. It names the reader to run, not a file count. Directory inspection
has not read either log's records.

```sh
rea inspect-artifact ./logs --detail complete --json |
  jq -r '.normalized_result.substeps[] | select(.operation == "inventory_artifact")
    | .evidence.normalized_result.occurrences[]
    | select(.artifact_format == "evtx") | .logical_path'
```

For example, if this prints `application.data` and `system.data`, run
`rea inspect-evtx-archive ./logs/application.data --json` and repeat with
`./logs/system.data`. Each result counts events in that file alone.

## What this version reads

Records are reported in file order. For each record the inventory keeps the
chunk it was found in, its byte offset inside that 64 KiB chunk, the
`EventRecordID` its header states as a lossless decimal string, the record-header
timestamp (`header_timestamp`) with all seven fractional digits, and the
byte extent the record declares. Each chunk reports its position in the file
as `chunk_number`, the event numbers and timestamps of its first and last
record, and whether its header checksum (`checksum`) and record-data checksum
(`record_data_checksum`) matched. Older saved reports omit `record_data_checksum`. When a damaged record ends
the walk inside a chunk, the records after that point were never examined, so
the chunk's `last_event_record_id` and `last_timestamp_ms` are `null` rather
than the last record that was listed.

REA inventories record headers and decodes embedded XML when the record
contains serialized text. Ordinary Windows records contain BinXML token
streams, which REA reports as `xml_problem: "binary-xml"`. For decoded text,
each event reports `channel`, `provider_name`, `provider_guid`,
`xml_event_id`, `version`, `level`, `task`, `opcode`, `keywords`,
`event_timestamp` (`TimeCreated/@SystemTime`), `computer`, `xml_record_id`,
`activity_id`, `related_activity_id`, `process_id`, `thread_id`, `user_id`
(`Security/@UserID`) and its `EventData` values in document order. Nothing is
inferred from the record number: a field the document omits is `null`, and
`xml_event_id` / `xml_record_id` / `process_id` and the other numeric fields
keep the document's text, because providers have emitted non-decimal text
there. The `EventRecordID` the XML states is reported separately from the
record header's `event_record_id`; they can disagree.

A record whose XML is empty, not decodable text, ill-formed, carries a
DOCTYPE, or has no `Event`/`System` element keeps its header facts and reports
the reason in `xml_problem`; its XML-derived fields stay `null`. One such
record does not end the walk or discard its neighbours. `summary.events_without_xml`
counts them, and `source_coverage.event_xml` is `decoded` only when every
listed record's document was read. REA reads `EventData` values as text.
It does not resolve event templates, substitution arrays or per-record
checksums.

`xml_problem: "not-utf8"` identifies a payload that REA cannot decode as text
or recognize as BinXML. The XML projection allows up to 8,192 document nodes per
record. A record above that limit reports `xml_problem: "node-limit"` and
`xml_node_limit: { maximum, required }`. Check
`source_coverage.xml_projection_limit` for the page result. `max_records`
controls the number of records returned per page.

## Interpret a decoded document with no payload values

Check `source_coverage.typed_payload_values` separately from `event_xml`.
For example, each of these one-record pages reports `event_xml: "decoded"`.
The text inside `EventData` determines whether the page has a payload value.

| XML fragment                | Reported `data`                   | `typed_payload_values` |
| --------------------------- | --------------------------------- | ---------------------- |
| `<EventData/>`              | Empty array                       | `not-decoded`          |
| `<Data Name="n"/>`          | One entry with `value: null`      | `not-decoded`          |
| `<Data Name="n">   </Data>` | One entry with three spaces       | `decoded`              |
| `<Data Name="n">007</Data>` | One entry with the string `"007"` | `decoded`              |

If `data` is empty, also check `user_data_element`. For example,
`<UserData><EventXML><Field>x</Field></EventXML></UserData>` reports
`"EventXML"` there. The fields inside that element remain undecoded.

## Match a record across pages and copies

Use `event_id` to match the same record in overlapping pages of one
snapshot. REA derives this identifier from the archive digest and record
location. Copying the same bytes to another path preserves it. Adding a
record changes the archive digest, so a record at the same location in the
new snapshot can have a different `event_id` even if its own bytes match.

For example, a one-record log and a two-record log can both begin with
`event_record_id: "1"`. Keep the snapshot identity with that header number.
For the provider's event type, look for `xml_event_id` and `provider_name`.
Both can be `null` even when REA assigned an `event_id`.

## Page through the records

The walk inventories records across the whole file, but one call lists at most
`max_records` of them (default and maximum 20,000), starting at the zero-based
file-order ordinal `offset` (default 0). The size of the retained Evidence
depends on the XML fields in the listed records. Chunk facts and diagnostics
always cover the whole file.

`page` reports `offset`, `limit` (the effective `max_records`), `returned`,
`total` records inventoried and `next_offset` (null when no records remain).
`summary.events` counts the records the walk inventoried across all pages,
matching `page.total` on every page. The XML reader examines only the listed
records, so `summary.events_without_xml` counts failures among `page.returned`
records. Reports saved before XML support omit this count and
`source_coverage.xml_projection_limit`.
When records remain, a `record-limit-reached` diagnostic names the
`offset=` value for the next call. The file tail starts at the larger of 0 and
`page.total` minus `max_records`. For a 33,227-record log:

```sh
rea inspect-evtx-archive ./Application.evtx --offset 13227 --max-records 20000 --json
```

File order is oldest first only in a log that has not wrapped. A wrapped log
reuses its oldest chunks, so newer records can sit in earlier slots. In that
case, use the record identifiers in `chunks[]` to find the newest chunk; the
ordinal of its first record is the sum of `events` over the chunks before it.

Check `page.returned` before interpreting XML coverage. An `--offset` at or
beyond `page.total` succeeds with an empty page and `next_offset: null`.
That page reports `source_coverage.event_xml: "decoded"` and zero
`events_without_xml` even if every earlier record failed to decode. To check
the whole log, start at offset 0 and sum `summary.events_without_xml` across
the pages reached by following `page.next_offset`.

Each page is separate Evidence. Use a stable copy of the log and compare the
artifact SHA-256 before combining pages or summing counts. Equal paths and
page totals can describe different file contents.

## Sources and coverage

`source_coverage` states what the inventory examined. `event_xml` is `decoded`
when every listed record's embedded document was read and `partial` when at
least one reported an `xml_problem`; `typed_payload_values` is `decoded` when a
listed record carried at least one readable `<Data>` value and `not-decoded`
otherwise, and `templates` is always `not-resolved`. `xml_projection_limit` is
`not-reached` unless the node ceiling refused a listed record, in which case it
is `refused-every-undecoded-record` when the ceiling is the only reason a listed
document was not read and `refused-some-records` when some were refused for
another reason too. `record_checksums` is
always `not-verified` and `network` is always `not-contacted`. `status`
describes parse loss, not the selected page: it is `complete-within-scope` only
when every chunk was read without a structural diagnostic. A diagnostic limit,
a truncated record, an undecodable chunk or a chunk whose first record
identifier disagrees with the identifier in that record makes it `partial`, and
each cause appears in `diagnostics`. Records left out by `offset` or
`max_records` were examined and do not make it `partial`.

File and chunk header checksums are checked when enabled. REA also compares the
CRC32 of each chunk’s declared record-data region with the value in its header
when the check is enabled and the stated bounds are valid. A mismatch reports
`record-data-checksum-mismatch` for that chunk and leaves readable records
listed. This check covers the region as a whole. A stored file-header
checksum that does not match its first 120 bytes, a dirty flag (the log was not
cleanly closed, so its chunk count and tail records may be stale), first and last
chunk numbers that do not span the declared chunk count, and, on a clean walk
that observed records, a next record identifier that is not one past the
highest observed record identifier are each diagnostics and make coverage
`partial`; the readable records are still listed. Undefined file-header flag
bits are also a `file-header-unknown-flags` diagnostic and make coverage
`partial`; the readable records are still listed. A full flag is named in
`limitations` instead: if the log wrapped, earlier records may have been
overwritten and file order may not be oldest first.

A missing `next-record-id-mismatch` does not establish that the counter
agrees with the records. For example, run
`rea inspect-evtx-archive capture.evtx --detail complete --json` on a
one-record log with record identifier `1` and next identifier `99`. A
bad file header checksum allows both `file-header-checksum-mismatch`
and `next-record-id-mismatch` to appear. If only the chunk header
checksum is bad, the walk reports `chunk-checksum-mismatch` and skips
the counter check even though it lists the record.

A chunk is numbered by its physical position in the file, never by a value
stored in the chunk. The first event record number at `0x08` and the first
record identifier at `0x18` are distinct fields. A disagreement between the
identifier and the first record's own identifier is reported as
`first-record-id-mismatch`.

The declared file chunk count and the physical chunk-slot count are reported
separately. Logs exported with `wevtutil epl` keep zero-filled slots after the
declared chunks; those slots are unused space and do not affect coverage. Any
other disagreement, including a nonzero slot after the declared chunks, is
partial coverage; readable chunks are still inventoried. Both endpoint identifiers are checked after a complete chunk walk,
and each record must carry a matching trailing size. A chunk without records can
state 0 or the all-ones value that Windows writes; any other identifier there is
a mismatch. Child identifiers include
the source digest, so identical paths or positions do not conflate different logs.

The chunk's last-record offset bounds the last record's start. The free-space
offset marks the end of the used region. Stale bytes at or beyond that
boundary can remain after a log wraps. REA skips those bytes.

If the last declared record ends before the free-space offset, REA accepts
zero padding in the gap. Nonzero bytes there trigger `invalid-chunk` and
partial coverage even when the chunk checksum matches. REA keeps the records
it read, leaves `last_event_record_id` and `last_timestamp_ms` null and
does not count another record in the gap. Check the byte range in the
diagnostic before treating the last listed event as the chunk's final event.

Invalid or inconsistent offsets leave the live region unknown and make
coverage partial. An incomplete final chunk is also reported and skipped.

## Structure and bounds

A file without the `ElfFile` signature is reported as `not-an-evtx-file`. If
the signature is present and the file ends before the 128-byte header, the
diagnostic is `truncated-header`. A file of 4 to 7 bytes that ends inside the
signature gets the same diagnostic. A complete header with an invalid block size
is reported as `invalid-header`. A chunk that does not start with `ElfChnk` is
skipped with `invalid-chunk`, and its neighbours are still read.

`max_file_bytes` (64 MiB) bounds the read. A file over that limit is refused
with a resource error before parsing starts, so it yields no inventory at all.
`max_records` (20000) bounds the records listed per call; see
[Page through the records](#page-through-the-records). Diagnostic growth is bounded separately, because one malformed
chunk can contain many bad records.

## Default delivery and the agent result budget

With `detail` omitted, the CLI and MCP return the full inventory inline when
it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget),
which defaults to 32,768 compact JSON bytes. An over-budget summary includes
the artifact identity, file version, page counts and source coverage. The CLI
normally keeps the complete parent in the Evidence cache. Its `delivery`
reports the byte count, budget and recovery options. MCP can return an
over-budget summary when the session retains Evidence and offers
`inspect_analysis_view` for paging. Other sessions get the complete inventory
subject to the MCP transport limit. The linked budget reference explains
paging and rerun options when the summary is withheld or the CLI saves no
copy.

`detail: "complete"` requests the full inventory inline even when it exceeds
the agent result budget. The MCP transport limit still applies.
`detail: "summary"` requests the summary explicitly and retains the complete
Evidence. On the CLI, pass `--evidence_output` to save the complete bundle:

```sh
rea inspect-evtx-archive /absolute/path/to/Application.evtx --json
rea inspect-evtx-archive /absolute/path/to/Application.evtx --detail summary \
  --evidence_output /absolute/path/to/page-0.json --json
```

## Retain the complete inventory with a summary

Keep the same log available until you have saved every page. Start at
offset 0 and write a **new bundle for each page**. For the 33,227-record
log above, run this command to save the first page.

```sh
rea inspect-evtx-archive ./Application.evtx --offset 0 --max-records 20000 \
  --detail summary --evidence_output "$PWD/page-0.json" --json
```

Read `summary.normalized_result.summary.page.next_offset` from the CLI reply.
Here it is `20000`. Repeat with `--offset 20000` and
`--evidence_output "$PWD/page-20000.json"`. Continue until `next_offset` is
`null`. Reusing an existing output path is refused.

Compare `summary.normalized_result.artifact.sha256` on every page before
combining pages. The reply also includes counts, source coverage and the ID
and digest of the complete parent Evidence for that call. The bundle retains the
parent with its diagnostics. Both parents report a `page.total` of 33,227.
Their `events` arrays contain 20,000 and 13,227 records respectively.
Check `source_coverage` separately for parse gaps. Even
`complete-within-scope` does not mean a single bundle holds every record.
