# Saved .NET traces

`inspect_nettrace` / `rea inspect-nettrace` reads a trace that `dotnet-trace`
saved as a `.nettrace` file. It shows which .NET runtime and application events
were recorded, how many came from each provider, and whether the recorder lost
any. It reads only that file and never contacts a running process.

```sh
rea inspect-nettrace ./app.nettrace --json
```

You can also ask your agent to inspect the file for you.
`rea inspect-artifact` recognizes a trace by its contents, whatever the file is
called, and recommends this command.

A trace can contain sensitive data from the recorded application, such as names
and event contents. Treat the file and saved Evidence accordingly.

## Supported versions

REA reads NetTrace versions 4 and 5. The .NET runtime writes version 4,
including .NET 8, 9 and 10. Some collectors, such as Microsoft's `one-collect`
for Linux, write version 6. REA names that version in `format_version`, reports
`unsupported-version`, and decodes no events. The trace itself may still be
valid. Older `.netperf` files are a different format and are not recognized.

## Read the result

- `recording` holds facts about the recorded process and its clock.
  `recorded_process_id` is historical. Another program may use that number now.
- `event_types` lists each kind of event once: provider, event ID, name,
  version, level, keywords, opcode and count.
- `events` lists events in file order. `metadata_id` points to the matching
  entry in `event_types`.
- `providers` lists up to 1,000 providers in descending event-count order.
  `sampled: true` marks periodic samples, which do not record every occurrence.
- `time_range` gives the earliest and latest event. REA derives the UTC values
  from the recorded clock.

File order is not guaranteed to be time order. To order events, compare
`timestamp` values. Divide a difference by `timestamp_frequency_hz` for seconds.

`event_name` is null when the file states no name, which is usual for
`Microsoft-Windows-DotNETRuntime`. Identify those events by provider and event
ID. For example, event ID 80 from that provider is an exception being thrown.

`payload_offset` and `payload_bytes` locate the recorded contents of each
event. Stack IDs are retained without resolving them to method names.

## Read recorded .NET exceptions

Set `max_exception_payload_bytes` to decode the payloads of
`Microsoft-Windows-DotNETRuntime` event 80, version 1 (`ExceptionThrown_V1`),
on the listed page. Other event payloads stay opaque. Omit this parameter to
list headers only.

```sh
rea inspect-nettrace ./app.nettrace --max-exception-payload-bytes 1048576 --json
```

A decoded `exception_payload` contains the recorded exception type and
message, instruction pointer, HRESULT, flags and CLR instance ID. The
instruction pointer uses the recording's pointer width and is a historical
address. The unmodified exception message may contain sensitive data.
Conflicting definitions or an incomplete replacement definition leave a known
metadata ID unresolved. REA retains those event headers and payload locations,
and omits their event types and decoded exception fields.

`source_coverage.payloads` counts decoded and unavailable payloads in the
selected page for this event type. The event headers and trace totals are still
returned when one payload is malformed, truncated or over budget. For
`byte-budget-exceeded`, compare the event's `payload_bytes` with the reported
`remaining_bytes`. Retry from its `ordinal` with a smaller `max_events` or a
higher `max_exception_payload_bytes`, up to 4 MiB.

## Missing and lost events

An event that is absent was not recorded. That does not show it did not happen:
the file does not state which providers, keywords and levels were enabled.

`loss.lost_events` counts events the recorder dropped, found from gaps in each
thread's sequence numbers. Two cases are reported without a count:

- `sequence-start-gap`: a thread first appears after number 1, so earlier events
  may be missing.
- `sequence-reset`: numbering went backwards, usually because the operating
  system reused a thread ID.

## Coverage

`source_coverage.status` has three values:

- `complete-within-scope`: every event header was read and no loss was found.
- `partial`: events were lost, or `diagnostics` names a problem in the file.
- `not-decoded`: the file is not a trace, uses an unsupported version or ends
  before its recording header.

If a recording was interrupted, the file can end early. REA keeps the events
before the cut and reports `truncated-stream`. A damaged block is skipped as
`malformed-block`, and reading continues with the next one. Events in a skipped
block are not counted as lost.

NetTrace files carry no checksums. A changed value that still fits the format,
such as a byte inside an event's contents, cannot be detected.
`complete-within-scope` does not prove that the file is unaltered.

`unknown-metadata` means events refer to a type the file never described. They
stay in `events` and are counted in `summary.unknown_metadata_events`.
`conflicting-metadata` also counts events with a metadata ID assigned to
different event identities. Their headers stay visible, with no decoded
payload or matching `event_types` entry.

## Large traces

REA reads files up to 64 MiB. Every event is counted, but one call lists at most
20,000. Continue from `page.next_offset`:

```sh
rea inspect-nettrace ./app.nettrace --offset 20000 --json
```

An `event-limit-reached` diagnostic names the next offset and does not make
coverage partial. When a result is too large to return inline, REA gives a
summary and keeps the full result as described in the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget).

## Source

REA follows Microsoft's
[NetTrace format description](https://github.com/microsoft/perfview/blob/main/src/TraceEvent/EventPipe/NetTraceFormat_v5.md).

The supported exception layout is documented in
[.NET runtime exception events](https://learn.microsoft.com/en-us/dotnet/fundamentals/diagnostics/runtime-exception-events#exceptionthrown_v1-event).
