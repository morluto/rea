# Kubernetes audit logs

`inspect_artifact` / `rea inspect-artifact` inventories one selected local
Kubernetes API server audit log (JSON-lines) offline, without contacting a
cluster, running `kubectl`, or interpreting audit policy. It reports line,
stage, and verb totals plus a bounded sample of requests joined on `auditID`.

```bash
rea inspect-artifact /absolute/path/to/kubernetes-audit.jsonl --json
```

To raise or lower the per-line JSON record budget:

```bash
rea inspect-artifact /absolute/path/to/kubernetes-audit.jsonl --json \
  --artifact-limits '{"kubernetes_audit_log":{"line_bytes":8388608}}'
```

MCP accepts an absolute filesystem path and preserves that exact selection:

```json
{
  "name": "inspect_artifact",
  "arguments": {
    "path": "/artifacts/kubernetes-audit.jsonl",
    "artifact_limits": {
      "kubernetes_audit_log": { "line_bytes": 8388608 }
    }
  }
}
```

A Kubernetes audit log declares no inner archive members; the inventory is
attached to the root occurrence (`format_metadata.kind: "kubernetes-audit-log"`),
and `extract_artifact` has nothing to unpack.

## Recognition and versions

REA recognizes a file as `kubernetes-audit-log` when its first non-padding
record is a JSON object containing `auditID` and a known Kubernetes audit
`stage` (`RequestReceived`, `ResponseStarted`, `ResponseComplete`, or `Panic`).
Empty lines, JSON whitespace, and one leading UTF-8 BOM (`U+FEFF`) are treated
as padding.

- **Modelled API versions:** `audit.k8s.io/v1` and `audit.k8s.io/v1beta1`.
- **Other API versions:** lines declaring another `apiVersion` still contribute
  their `auditID` and `stage` to the join and totals, with
  `unsupported_version: true`, and their request, user, object, and response
  fields are left uninterpreted.

## Observations

The `format_metadata` object on the occurrence reports whole-file counts alongside
bounded samples:

- **Line and record totals:** `line_count`, `event_count`,
  `oversized_line_count`, `line_bytes_limit`, `malformed_line_count`,
  `trailing_bytes` (bytes after the final newline), `depth_limited_line_count`,
  `unsampled_event_line_count`, and `unlisted_verb_line_count`.
- **Histograms:** `stage_counts` and `verb_counts`, sorted by Unicode code
  point. Up to `32` distinct verb labels are retained; events with additional
  verbs increment `unlisted_verb_line_count`.
- **Malformed lines:** up to `16` diagnostics in `malformed_lines` (`line`,
  `reason`, and a bounded `excerpt`), with the remaining count in
  `omitted_malformed_lines`. Lines that are invalid UTF-8, not JSON objects,
  missing `auditID`, or naming an unknown `stage` are counted here rather than
  dropped silently.
- **Joined request sample (`events`):** up to `32` distinct `auditID` values,
  joined without reordering out-of-order lines. Each entry records `audit_id`,
  `request_uri`, `verb`, `username`, `user_groups`, `source_ips`, `user_agent`,
  `resource`, `namespace`, `object_name`, `response_code`,
  `response_code_line`, `stages`, `omitted_stage_lines`,
  `request_fields_omitted`, `depth_limited`, and `unsupported_version`.
- **Stage window:** each sampled request retains up to `4` stage records (the
  first occurrence of each observed `stage`). Repeated stages on a sampled
  `auditID` increment `sample_duplicate_stage_line_count` and
  `omitted_stage_lines`; sampled requests lacking `ResponseComplete` or `Panic`
  are counted in `sample_missing_terminal_stage_count`.

## Limits, coverage, and exclusions

- **File size ceiling:** `4 GiB` (`4,294,967,296` bytes) fixed maximum. Larger
  files are refused at admission.
- **Per-record line budget:** `artifact_limits.kubernetes_audit_log.line_bytes`
  defaults to `4 MiB` (`4,194,304` bytes) and accepts `1 byte` to `16 MiB`
  (`16,777,216` bytes). Complete lines exceeding `line_bytes` are counted in
  `oversized_line_count` and skipped without parsing; their event, stage, and
  verb facts remain unknown. See
  [artifact reader admission](../../reference/limits-and-recovery.md#artifact-reader-admission).
- **JSON tokenizer depth:** the streaming tokenizer stops at `64` nested
  containers per line so deeply nested ignored bodies cannot exhaust memory.
  Lines hitting this cap increment `depth_limited_line_count`, and fields later
  on the same line are not read.
- **Sample field-text budget:** optional request fields across the `32`-request
  sample share a `128 KiB` retained-text budget; values exceeding it are left
  `null` and marked with `request_fields_omitted: true`.
- **Coverage and exclusions:** coverage is reported as `unknown` with explicit
  limitations. Request and response object bodies (`requestObject`,
  `responseObject`), annotations, impersonation metadata, and audit policy are
  not interpreted, and source completeness and authenticity are unknown.
