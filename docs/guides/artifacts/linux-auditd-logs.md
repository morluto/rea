# Linux auditd logs

Use `rea inspect-artifact /artifacts/audit.log --json` on a local text
capture. In the `inventory_artifact` substep, look for the root occurrence
with `logical_path: "."` and `format_metadata.kind: "auditd-log"`.

## Reconcile repeated records across nodes

Keep the node in the event identity when combining logs. Save these lines
as `nodes.log` and run `rea inspect-artifact nodes.log --detail complete --json`.

```text
node=a type=PATH msg=audit(1748451600.321:7): item=0 name="/a"
node=a type=PATH msg=audit(1748451600.321:7): item=1 name="/b"
node=b type=PATH msg=audit(1748451600.321:7): item=0 name="/a"
```

The timestamp and serial match on all three lines. The two paths on node
`a` belong to one event. Node `b` contributes a second event, and
`duplicate_record_count` is zero.

Change only `node=b` to `node=a` and inspect again. Line 3 now repeats
line 1 exactly. The root reports one event and three records, with a
`PATH` count of three in `event_type_counts`. The event's `record_types`
counts two distinct `PATH` records, and its `duplicate_record_count` of
one accounts for the difference.

### Check the duplicate count within a large event

Even a log containing just one event can have more duplicate records
than `duplicate_record_count` reports. REA retains the first 1,024
distinct record digests per event. Later records can still match those
digests, but new digests no longer enter the set.

For example, start with 1,025 `PATH` lines for one event that differ only
in `item=0` through `item=1024`. Append one exact copy. Both logs below
have `record_count: 1026`.

| Line copied | `duplicate_record_count` | Event's `PATH` count in `record_types` |
| ----------- | ------------------------ | -------------------------------------- |
| `item=1023` | 1                        | 1,025                                  |
| `item=1024` | 0                        | 1,026                                  |

Check the inventory's `limitations` for the lower-bound warning before
using the event's type counts as counts of distinct records.

## Check what survived a cut record

Suppose the capture contains these two lines and ends immediately after
the last digit on the second line.

```text
type=SYSCALL msg=audit(1748451600.321:7): success=yes
type=SYSCALL msg=audit(1748451600.321:8
```

The reader retains event `1748451600.321:7`. Both `record_count` and
`event_count` are 1 here. The second line lacks the closing `):` delimiter.
Look in `malformed_lines` for line 2 and its excerpt. The `trailing_bytes`
value of 39 counts the bytes present in the unfinished line. It cannot
tell you how many bytes were lost.

If the capture contains only the unfinished header, check the last
byte. Both files below fail with `details.format: "auditd-log"`, but
`details.failure_kind` depends on the line ending.

| Bytes in the capture                    | `details.failure_kind` |
| --------------------------------------- | ---------------------- |
| 39 bytes ending at the digit `8`        | `truncated`            |
| The same 39 bytes followed by LF (`0a`) | `malformed`            |

If the LF is followed by the complete record for serial 7 and another LF,
inspection retains that event with `unknown` coverage. The damaged header
appears as line 1 in `malformed_lines` and `trailing_bytes` is zero. Preserve
the original line endings when reproducing a failure. Adding a delimiter
cannot restore the missing fields.

## Check the event count on large captures

The `events` array samples up to 32 events. The reader retains up to
4,096 distinct event identities for grouping. Beyond that window,
consecutive records for the same new identity count as one event.

For example, after 4,096 distinct events, three records for two new
identities in the order A, A, B bring `event_count` to 4,098. In the
order A, B, A the reader counts A twice and reports 4,099. Both captures
have the same `record_count` of 4,099.

Check `event_count_identity_omitted` first. If it is true, the reader
ran out of space to track new identities beyond the grouping window.
It sets neither bound flag, so `event_count_upper_bound: false` does
not establish an exact count.

When `event_count_upper_bound` is true, a split event may have inflated
both `event_count` and `omitted_events`. Use the original records to
confirm the number of distinct events in either case.

## Read a log larger than 4 GiB

The reader admits files up to 4 GiB by default. A larger file is refused with
`details.reader_limit` naming `artifact_limits.auditd_log.file_bytes` and the
measured size as `required_value`. Set that value on the next call:

```bash
rea inspect-artifact /artifacts/audit.log \
  --artifact-limits '{"auditd_log":{"file_bytes":8589934592}}' --json
```

The log is streamed, so a larger allowance costs time rather than memory.
