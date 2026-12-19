# Linux auditd logs

Use `rea inspect-artifact /artifacts/audit.log --json` on a local text
capture. In the `inventory_artifact` substep, look for the root occurrence
with `logical_path: "."` and `format_metadata.kind: "auditd-log"`.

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

If the capture contains only that unfinished line, inspection instead
fails with `details.format: "auditd-log"` and
`details.failure_kind: "truncated"`. Recover the original log segment
before relying on the final event. Adding a delimiter cannot restore
the missing fields.
