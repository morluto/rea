# Kubernetes audit logs

A kube-apiserver audit log is JSON lines: one event per line, written by
`--audit-log-path`. `inspect_artifact` recognizes the format from the first event and
reports what the file declares, offline. Nothing is sent to a cluster.

## What the inventory reports

Measured on a two-line log whose events share a request pair (`RequestReceived`, then
`ResponseComplete` with `responseStatus.code: 200`):

```json
{
  "kind": "kubernetes-audit-log",
  "line_count": 2,
  "event_count": 2,
  "oversized_line_count": 0,
  "line_bytes_limit": 4194304,
  "malformed_line_count": 0,
  "malformed_lines": [],
  "omitted_malformed_lines": 0,
  "sample_missing_terminal_stage_count": 1,
  "sample_duplicate_stage_line_count": 0,
  "stage_counts": [
    { "label": "RequestReceived", "count": 1 },
    { "label": "ResponseComplete", "count": 1 }
  ],
  "verb_counts": [{ "label": "get", "count": 2 }],
  "unlisted_verb_line_count": 0,
  "trailing_bytes": 0
}
```

Each sampled event is joined on its `auditID` and carries the request id, verb, user,
object reference, response code and the stages seen for it, with the line number of each
stage. The sample is bounded; the totals are not.

## What stays unknown

The inventory reports the coverage as `unknown`, not `complete`, and says why:

- Request and response bodies, annotations, impersonation metadata and the audit policy
  are not interpreted.
- A sampled `auditID` with no `ResponseComplete` or `Panic` stage leaves capture
  coverage unknown, and that count is reported.
- The log is not treated as complete or authentic: a rotated or truncated file looks the
  same as a full one from the bytes alone.

## Per-record allowance

`artifact_limits.kubernetes_audit_log.line_bytes` bounds the largest audit record the
reader inspects (default 4 MiB, range 1 byte to 16 MiB). A longer complete line becomes a
capacity skip, counted in `oversized_line_count`, and its event, stage and verb facts
stay unknown. Raise the allowance on the next call to read it, or select a log with
smaller records. Malformed lines are counted and a bounded sample of them is retained, so
a corrupt capture does not hide the rest of the file.
