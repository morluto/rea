# Kubernetes audit logs

REA inventories exported Kubernetes API audit logs locally. It reports line,
stage and verb totals, plus a bounded sample of requests joined by `auditID`.
It does not contact a cluster or run `kubectl`.

## Inspect a log

Use a JSON-lines file with one audit event per line. The first non-empty record
must contain a string `auditID` and a recognized stage: `RequestReceived`,
`ResponseStarted`, `ResponseComplete` or `Panic`. REA accepts leading blank lines,
JSON whitespace and a leading UTF-8 BOM.

```bash
rea inspect-artifact /artifacts/audit.jsonl --detail complete --json
```

Use `--detail complete` to read the inventory inline. Even 32 distinct
requests with 1 KiB request URIs can put both the Evidence and its summary
over the default 32,768-byte delivery budget. If a previous call returned
`delivery.next` without `normalized_result`, follow that call to read the
saved Evidence. Raising `line_bytes` only changes which lines get parsed.

The format name is `kubernetes-audit-log`. In the `inventory_artifact` substep,
find the root occurrence with `logical_path: "."`. Its `format_metadata` contains
the audit inventory. The log declares no child members.

For MCP, select the absolute file path with `open_binary`, then call
`inspect_artifact` with `detail: "complete"` in that session to read the
inventory inline.

## Read the inventory

| Fields                                                                     | Meaning                                                                         |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `line_count`, `event_count`                                                | Lines scanned and valid audit stage lines. Blank lines count as lines.          |
| `stage_counts`, `verb_counts`                                              | Histograms with `label` and `count` rows.                                       |
| `events`                                                                   | A sample of requests grouped by `audit_id`, rather than every stage line.       |
| `oversized_line_count`, `line_bytes_limit`                                 | Lines omitted by the effective per-line allowance.                              |
| `malformed_line_count`, `malformed_lines`, `omitted_malformed_lines`       | Invalid records, sampled diagnostics and diagnostics omitted from that sample.  |
| `unsampled_event_line_count`, `unlisted_verb_line_count`                   | Valid stage lines or verb occurrences outside the retained samples.             |
| `sample_missing_terminal_stage_count`, `sample_duplicate_stage_line_count` | Missing terminal stages and duplicate stage lines within the request sample.    |
| `depth_limited_line_count`, `trailing_bytes`                               | Lines that reach the JSON depth bound and bytes in the final unterminated line. |

Each sampled request can retain its URI, verb, user, groups, impersonated
username and groups, source IPs, user agent, object reference (`api_group`,
`api_version`, `resource`, `subresource`, `namespace`, `object_name`), and
response outcome (`response_code`, `response_status`, `response_reason`). Each
entry in `stages` identifies the stage, response code and one-based source
`line`.

The first interpreted stage in file order supplies the sampled request's
`verb` and `username`. Later stages can contribute to `verb_counts`
without filling those fields. For example, save these lines as
`stages.jsonl` and run `rea inspect-artifact stages.jsonl --detail complete --json`.

```jsonl
{"auditID":"r","stage":"RequestReceived"}
{"auditID":"r","stage":"ResponseComplete","verb":"get","user":{"username":"demo"},"responseStatus":{"code":200}}
```

The histogram counts `get` once. The single sampled request has
`verb: null` and `username: null`, even though its `response_code` is
200 from line 2. Check the original lines for that `auditID` before
concluding that the log lacks a verb or user.

The request's `response_code` is the first code REA can read as a safe
integer from a JSON number in file order. Check the original
`responseStatus.code` when a stage reports `null`. The value can be
present but unusable.

For example, suppose line 1 is `ResponseStarted` and line 2 is
`ResponseComplete` with code 403 for the same request. Changing only the
JSON value on line 1 gives these results.

| Line 1 code        | First stage's `response_code` | Request's `response_code` | `response_code_line` |
| ------------------ | ----------------------------- | ------------------------- | -------------------- |
| `200.0`            | 200                           | 200                       | 1                    |
| `"200"`            | `null`                        | 403                       | 2                    |
| `200.5`            | `null`                        | 403                       | 2                    |
| `9007199254740992` | `null`                        | 403                       | 2                    |

All four logs have `event_count: 2` and `malformed_line_count: 0`. A
zero malformed-line count does not establish that every code was read.

`response_code_line` identifies its source even if the four-stage sample
later drops that line. For example, a repeated `ResponseStarted` on line 4
can supply the first code (201) and then give up its slot to
`ResponseComplete` on line 5 (500). The request still reports 201 from
line 4. Check the terminal stage's own code for the outcome and use the
original log to look up an omitted line. `impersonated_username` and `impersonated_groups` are taken from the first
interpreted stage that supplies `impersonatedUser`. `response_status` and
`response_reason` are taken from the stage that supplies `response_code` (or
from the first interpreted stage that supplies `responseStatus` when no stage
supplies a code), so a later `ResponseComplete` stage fills them when earlier
stages omit them without mixing code and text across different stages. When
the stage that supplies the first readable code omits `responseStatus.status`
or `responseStatus.reason`, REA reports `null` for the omitted field even if
an earlier stage supplied its text.

For a retained stage, use its `source_range.offset` and `source_range.length` to read the line from
the same log. The offset counts bytes from zero, including skipped lines.
The length includes any leading BOM, padding and the CR in CRLF. It excludes
the LF delimiter. The inventory does not embed the line.

`request_received_timestamp` gives epoch milliseconds, or `null` if the request
time is missing or invalid. `request_received_timestamp_raw` and
`stage_timestamp_raw` retain the original JSON string values of
`requestReceivedTimestamp` and `stageTimestamp`, including offsets and fractional
seconds. An invalid string can still appear here. Missing, non-string,
uninterpreted or over-budget text is `null`. A stage carries
`timestamp_text_omitted: true` when a timestamp string exceeded the text budget.

### Compare stage times for one request

`request_received_timestamp` describes when the API server received the
request. Subtracting this field across stages can give zero even when
the log records elapsed time. For example, two stages of one `auditID`
can both report `1748772000123` while their `stage_timestamp_raw` values
differ by 800 microseconds.

| Stage              | `stage_timestamp_raw`         |
| ------------------ | ----------------------------- |
| `RequestReceived`  | `2025-06-01T10:00:00.123100Z` |
| `ResponseComplete` | `2025-06-01T10:00:00.123900Z` |

Compare the two stage timestamps using a parser that preserves fractional
seconds and accounts for UTC offsets. Converting both to whole milliseconds
loses the difference in this example. If either value is missing, check
the original line before reporting a duration.

### Sample limits

The flags `request_fields_omitted`, `depth_limited` and `unsupported_version`
explain gaps in request data. `omitted_stage_lines` counts stage records beyond
the retained sample.

For example, `RequestReceived` and `ResponseComplete` records with the same
`auditID` contribute two to `event_count` and form one sampled request.
A final line without a newline is still processed when it fits the allowance.

## Bounds and recovery

The reader admits files up to 4 GiB by default. A larger file is refused with
`details.reader_limit` naming `artifact_limits.kubernetes_audit_log.file_bytes`
and the measured size as `required_value`. Set that value on the next call to
read the whole file:

```bash
rea inspect-artifact /artifacts/audit.jsonl \
  --artifact-limits '{"kubernetes_audit_log":{"file_bytes":8589934592}}' --json
```

The log is streamed, so a larger allowance costs time rather than memory.

The default line allowance is 4 MiB. Larger lines count as oversized and do not
contribute to event, stage or verb totals. Raise the allowance on the next call,
up to 16 MiB:

```bash
rea inspect-artifact /artifacts/audit.jsonl \
  --artifact-limits '{"kubernetes_audit_log":{"line_bytes":8388608}}' --detail complete --json
```

For MCP, pass both the line allowance and the delivery setting to
`inspect_artifact`.

```json
{
  "detail": "complete",
  "artifact_limits": {
    "kubernetes_audit_log": { "line_bytes": 8388608 }
  }
}
```

The result reports the effective policy in `effective_limits.kubernetes_audit_log`.
See [artifact reader admission](../../reference/limits-and-recovery.md#artifact-reader-admission)
for shared control semantics.

The inventory retains at most 32 audit IDs, four stage records per ID,
16 malformed-line diagnostics and 32 verb labels. Distinct stages take
precedence over repeated stages. The stage histogram includes admitted
lines beyond the request sample. The missing-terminal and duplicate-stage
counters cover only sampled IDs.

For example, start with one `ResponseComplete` for each of 32 distinct IDs.
Append two `RequestReceived` lines for a new ID, then repeat the first ID's
`ResponseComplete`. All 35 lines contribute to `event_count`. The new ID
accounts for both lines in `unsampled_event_line_count`, while the last line
still updates a sampled request. The result reports
`sample_duplicate_stage_line_count: 1` and
`sample_missing_terminal_stage_count: 0` even though the new ID has no
terminal stage in the file.

Check `unsampled_event_line_count` before drawing conclusions from a zero
missing-terminal count. To follow an unsampled ID, inspect all its stage
lines together in a separate local export.

Optional sample text, including timestamp strings, shares a 128 KiB budget.
ID and verb keys longer than
128 UTF-16 units are not sampled. An admitted event with a longer ID still
contributes to event and stage totals and `unsampled_event_line_count`.
JSON nesting stops at 64 containers.
Omitted fields remain unknown. There is no pagination or filtering for the
event sample.

## Interpretation limits

The reader interprets `audit.k8s.io/v1` and `audit.k8s.io/v1beta1` records.
A missing `apiVersion` uses the same interpretation. For other declared
versions, REA counts the event and stage but ignores the verb, request fields
and response code on that line.

When versions differ across stages of one `auditID`, `unsupported_version: true`
means at least one stage used an unsupported version. A later supported stage
can still supply the request fields. For example, an unsupported
`RequestReceived` on line 1 followed by a v1 `ResponseComplete` with code 403
on line 2 produces one sampled request with `response_code: 403` and
`response_code_line: 2`. The first stage's own response code remains `null`.

After recognition, the reader continues past malformed records and inspects
later valid records.

Coverage remains `unknown`. This inventory does not establish capture
completeness, audit-policy coverage or authenticity.

The reader skips unknown fields, annotations, user `uid`/`extra` fields and
request/response bodies when it interprets valid records. There is no raw-record
collection or body-inspection control. Diagnostic excerpts can include source
text. Usernames, groups, impersonated identities, source IPs and user agents
can remain in the metadata.
This output is not a redacted export. REA does not modify the source file.
