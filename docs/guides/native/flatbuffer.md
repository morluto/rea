# FlatBuffer containers

REA inspects schema-less FlatBuffer containers through `inspect-artifact` /
`inspect_artifact`. Parsing is static, bounded, read-only, and never executes or
modifies the target.

```sh
rea inspect-artifact ./model.tflite --json
```

For MCP, open the file with `open_binary`, then call `inspect_artifact`. The
summary keeps the complete Evidence; use `parent_evidence_id` with
`inspect_analysis_view` to read the recorded metadata.

## Recognition

A FlatBuffer starts with a little-endian 32-bit root-table offset at byte 0. A
4-byte printable `file_identifier` at bytes 4-7 is reported when the root table
begins after it (for example `TFL3` for TensorFlow Lite). Recognition validates
the root offset alignment, root table bounds, its vtable bounds, and at least
one in-range field offset before claiming the file. When the root table or
vtable lies beyond the initial probe it requests more bounded prefix bytes (up
to 4 MiB); files that still need a larger probe stay routed to their other
format or to `file`.

## What the summary reports

- the optional `file_identifier`, the root-table offset and the file size;
- one entry per visited table with its vtable and table byte extents;
- one entry per present field with its vtable slot, offset inside the table,
  inferred kind (`scalar`, `string`, `vector`, `table` or `unknown`), target
  offset where present, string length or vector element count, a bounded string
  preview, and the first vector element's inferred kind;
- table, field, string and vector counts, a `truncated` flag and offset-bearing
  diagnostics such as out-of-bounds field offsets or invalid vtables. Any
  diagnostic marks `truncated: true`. String previews decode strictly bounded
  UTF-8 without cutting a character; an invalid UTF-8 preview keeps the field
  length, reports a `null` preview and adds an `invalid-string` diagnostic.

## What stays unknown

Inspection is schema-less: without a `.fbs` schema, field names, enum and union
meanings, scalar widths and types are not known. Field kinds are inferred from
offsets and bounds, so a scalar that happens to point at a plausible structure
can be misclassified; field classification is structural evidence, not an
application-level interpretation. Nested tables reached through ordinary table
fields are summarized up to the depth allowance, and up to the first eight
tables of a table vector are summarized; deeper or later elements remain
unknown. The reader does not execute, repair, decompress, or validate the
buffer's application semantics.

## Limits

- The reader accepts files up to 64 MiB and reads the selected file once.
  Recognition grows its bounded probe prefix up to 4 MiB to reach a root table
  or vtable; files requiring a larger probe are not auto-classified.
- Traversal stops after 1024 tables, 16 nesting levels, 4096 fields in total or
  256 fields per table; it also caps string previews at 256 bytes, summarizes
  at most the first eight tables of a table vector and keeps at most 64
  diagnostics.
- Reaching a limit or malformed extent produces a bounded partial summary with
  `truncated: true` and an explicit diagnostic; files that are too large fail
  with the typed file-size limit before parsing.
