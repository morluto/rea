# Erlang BEAM files

`inspect_erlang_beam` / `inspect-erlang-beam` answers whether one selected
local file is a `FOR1`/`BEAM` IFF container, which chunks that form stores, and
which atom, export, import, lambda, and Code-header fields those chunks carry.
It reads the file without executing bytecode and does not require an Erlang
installation or BEAM emulator.

```bash
rea inspect-erlang-beam /absolute/path/to/app.beam --json
```

The CLI resolves relative paths against the caller's working directory; MCP requires
an absolute filesystem path. See the shared [caller-selected paths](reference/mcp-contracts.md#caller-selected-paths) contract for
the recorded selection:

```json
{
  "name": "inspect_erlang_beam",
  "arguments": { "path": "/artifacts/app.beam" }
}
```

## Compressed modules

Erlang releases can store modules compressed with gzip. `beam_lib:strip_files/1`
and `beam_lib:strip_release/1` write them that way, and so does the `compressed`
compiler option. The reader decompresses such a file and reports the module in
it. `artifact` still describes the file on disk, and `decompressed` gives the
size and SHA-256 of the module:

```json
"decompressed": { "compression": "gzip", "sha256": "…", "bytes": 25952 }
```

When `decompressed` is present, offsets in `form`, `chunks` and `code` count
from the start of the decompressed module. A failure that reports a decoded
offset sets `details.offset_space` to `"decompressed"`. That offset can exceed
the stored file size. To check a chunk digest, decompress the file first
(`gzip -dc app.beam > app.plain.beam`).
`max_file_bytes` limits the file and the decompressed module separately. Bytes
after the gzip data make coverage `partial`.

## Observations

The inline Evidence result contains the artifact path, SHA-256, and byte length.
`chunks` lists every IFF chunk name, byte range, and payload SHA-256.
Repeated names retain separate chunk occurrences. Decoded tables and the Code
header use the last occurrence of each name, matching OTP's loader; the chunk
inventory still exposes earlier payloads and their source ranges.

To verify `payload.sha256`, hash exactly the range in `payload.location`
(for a [compressed module](#compressed-modules), in the decompressed bytes).
The chunk's own `location` also includes the eight-byte IFF header and
any padding to a four-byte boundary. Request both ranges for the same
occurrence.

```sh
rea inspect-erlang-beam demo.beam --detail summary --evidence_output chunks.json \
  --view '{"kind":"beam","collection":"chunks","names":["AtU8"],"fields":["location","payload"]}' --json
```

For example, an `AtU8` chunk at offset 12 with a 50-byte payload spans
60 bytes. Hash bytes 20 through 69 inclusive. Bytes 70 and 71 are
padding, and the next chunk starts at 72.

Nonzero alignment padding makes coverage `partial`. The limitation identifies
the chunk, the number of nonzero bytes and the first affected offset.
Padding belongs to the form, so it does not increase `coverage.trailing_bytes`
or change the chunk's payload digest.

The BEAM form size bounds the parsed chunks. Bytes after the form remain part
of the artifact's byte length and SHA-256. They are unexamined by the chunk
reader, so the report sets `coverage.status` to `partial` and gives their exact
count in `coverage.trailing_bytes`. Older retained Evidence may omit the count.
When a selected atom, export, import, or lambda table has bytes left after its
declared entries, coverage is also `partial`. A limitation names the table and
counts its unexamined bytes. The report retains the decoded entries and the
full chunk range. `coverage.trailing_bytes` counts only bytes outside the FOR1
form, so it can be zero when a table leaves bytes unexamined.

When a selected `AtU8` or `Atom` table is decoded, `atoms` is the 1-based name table and
`module` is atom 1. An explicit zero atom count decodes to an empty `atoms` array
and `module: null`. Check the chunk name before interpreting the length bytes.

- Legacy `Atom` uses one-byte lengths and reports `atom_encoding: "latin1"`.
  For example, the payload `00 00 00 01 02 61 ff` gives the module name
  `aÿ`. The same payload in `AtU8` fails because `ff` is invalid UTF-8.
- `AtU8` reports `atom_encoding: "utf8"` and accepts both the pre-OTP 28
  table and the OTP 28+ compact table (negated count, compact-encoded name
  lengths). The compact payload `ff ff ff ff 20 61 62` gives the module
  name `ab` in `AtU8`. In `Atom` it yields a truncated table error.

`exports`, `imports`, and `lambdas` resolve atom indices to
those names when the table is present. Unresolved indices keep `function` or
`module` null.

Check for JSON `null` explicitly when listing unnamed exports. For example,
an `ExpT` row with `function_index: 2`, `arity: 0` and `label: 1` can
produce any of these results with `complete` chunk coverage:

| Names in the selected `AtU8` table | `exports[0].function` | Interpretation                         |
| ---------------------------------- | --------------------- | -------------------------------------- |
| `["app1", "xy"]`                   | `"xy"`                | Atom 2 names the function              |
| `["app1", ""]`                     | `""`                  | Atom 2 exists and has a zero-byte name |
| `["app1"]`                         | `null`                | Index 2 is outside the table           |

The last two rows can look identical in a text listing. Keep
`function_index` alongside the name to locate the reference in the
original atom table.

`code` reports the Code chunk instruction-set, opcode maximum, label count,
function count, and the instruction stream's byte range.

### Distinguish a missing table from a zero row count

Check the payload length of the last chunk of each name. An eight-byte
chunk header with no payload leaves no room for a four-byte row count.
The reader handles that case differently for the lambda table.

| Selected chunk | Absent          | Zero payload bytes     | Payload `00 00 00 00` |
| -------------- | --------------- | ---------------------- | --------------------- |
| `ExpT`         | `exports: null` | Truncated export table | `exports: []`         |
| `ImpT`         | `imports: null` | Truncated import table | `imports: []`         |
| `FunT`         | `lambdas: null` | `lambdas: null`        | `lambdas: []`         |

If `inspect-erlang-beam` reports a truncated import or export table,
recover the complete chunk before treating the table as empty.

A zero-byte `AtU8` falls back to an available legacy `Atom` table, following
[OTP 20.3's atom selection](https://github.com/erlang/otp/blob/a113f6117fd696ea6f84ed754055b4ec97a7ccb2/erts/emulator/beam/beam_load.c).
A nonempty `AtU8` retains UTF-8 precedence, including an explicit zero atom
count; malformed nonempty data fails instead of falling back. An empty atom
chunk without an alternate table still fails its required count header.
Absent and zero-byte optional `FunT` chunks produce `lambdas: null`, while a
four-byte zero row count produces `lambdas: []`. This follows
[OTP 29's positive-size lambda parsing rule](https://github.com/erlang/otp/blob/550d7b7898706c7822362c42e7b93120c1d1f29a/erts/emulator/beam/beam_file.c).
On success, empty payloads retain their ranges and SHA-256 in the chunk inventory. These
rules apply to the last occurrence of each chunk name; an empty final occurrence
does not revive an earlier payload of that name. Nonempty truncated tables remain
format failures.

## Select retained facts

With `detail` omitted, `inspect_erlang_beam` is an agent-budget operation.
Complete Evidence is returned inline when it fits the
[agent result budget](reference/limits-and-recovery.md#agent-result-budget)
(32,768 bytes by default). Larger results follow the delivery path:

- On MCP, a session that retains Evidence and offers `inspect_analysis_view`
  returns the retained summary with `delivery` facts. Follow `delivery.next` to
  page the complete record. If the summary exceeds the budget or cannot be
  retained, the call returns a `resource_constraint` error; use
  `details.reported_limits.agent_budget.next` to page the retained record.
  A session without retention returns complete Evidence within the transport
  limit.
- On the CLI, an over-budget result prints delivery facts and includes
  `summary` only when it fits. Follow `delivery.next` to page a saved result;
  if no copy was saved, append the flags from `delivery.rerun.complete` or
  `delivery.rerun.retained` to the original command, keeping its inputs.
- Explicit `detail: "complete"` returns all Evidence inline. Explicit
  `detail: "summary"` retains complete Evidence in the MCP session or saves it
  through the CLI `--evidence_output` option and returns the summary.

Request a summary with a `beam` view to read a few facts in the first call
while retaining the complete inspection:

```json
{
  "name": "inspect_erlang_beam",
  "arguments": {
    "path": "/artifacts/app.beam",
    "detail": "summary",
    "view": {
      "kind": "beam",
      "collection": "exports",
      "names": ["module_info"],
      "fields": ["function_index", "function", "arity", "label"],
      "limit": 20
    }
  }
}
```

`normalized_result.page.items` contains the matching rows. `source_index` is
zero-based in the original collection and scoped to `parent_evidence_id` and
that collection. It does not replace the original one-based atom `index` or a
lambda's own `index`. Every matching function name survives, including different
arities. Names are exact retained display strings; raw indexes remain available
when names are unresolved or displayed names collide.

Collections are `atoms`, `exports`, `imports`, `lambdas`, and `chunks`. `names`
selects atom/chunk names or function names; imports additionally support exact
`modules`. Filters intersect. `indices` selects original collection indexes;
`fields` selects that collection's own fields. Empty selector arrays match
nothing, and `fields: []` returns only `source_index`. Offset/limit page matching
rows in original order (defaults 0/64). Unfiltered pages slice the retained
collection; queries do not decode the file again.

For `chunks`, `names` matches the four-character IFF chunk tag (for example
`"AtU8"`, `"Code"`, `"ExpT"`); available `fields` are `index`, `name`,
`location`, and `payload`. For `lambdas`, `names` matches the resolved function
name from the atom table; `null` names (unresolved atom indices) are never
selected by a name filter. For `atoms`, `names` matches the decoded atom name
string.

`beam` keeps the module, form/Code bounds, original source coverage, and table
counts. A null count means no table was decoded; zero means a decoded empty
table. Missing tables and unresolved atom names remain explicit, and an empty
page does not establish runtime absence. Page coverage is separate from the
source's examined chunks and parser budgets.

CLI summary delivery requires a destination for the complete Evidence bundle:

```sh
rea inspect-erlang-beam /artifacts/app.beam --detail summary \
  --view '{"kind":"beam","collection":"exports","names":["module_info"],"fields":["function","arity"]}' \
  --evidence_output /reports/app-beam.evidence.json --json
rea inspect-analysis-view '{"source":{"kind":"evidence-file","path":"/reports/app-beam.evidence.json"},"view":{"kind":"beam","collection":"imports","modules":["erlang"]}}' --json
```

The bundle retains the complete report. Subsequent MCP queries may use
`source: {kind: "retained-evidence", evidence_id: parent_evidence_id}` or an
Evidence file. Retained and offline views still work after the original BEAM
file is deleted. Supplying `view` requires `detail: "summary"`; omitting it
returns only the structural summary. Selection changes delivery, not parsing or
coverage, and executes no bytecode.

## Limits and failures

The selected file is limited to 64 MiB by default (512 MiB maximum). At most
64 chunks and 4096 atoms are examined by default, and at most 65536 export,
import, and lambda rows together (`max_table_rows`, up to 1,048,576). A refusal
at any of these budgets reports `details.limit` with the field, its effective
value, range and default; raise it on the next call.

For example, suppose a module exports only `main/0`, imports one function
and has no lambdas. A view filtered to the single export still fails at
`--max-table-rows 1` because the parser also reads the import. Check
`details.limit.parameter` and `details.limit.required_value`. In this
example, keep the filter and allow both rows on the next call.

```sh
rea inspect-erlang-beam ./app.beam --max-table-rows 2 --detail summary \
  --view '{"kind":"beam","collection":"exports","names":["main"]}' \
  --evidence_output ./main.evidence.json --json
```

Choose a new bundle path. The view returns one row, and the saved parent
retains the import for a separate query.

Malformed `FOR1`/`BEAM` headers, truncated
chunks, and `AtU8` names that are not valid UTF-8 fail without partial success.
A truncated header, form, or chunk header reports `failure_kind: "truncated"`
and `format: "beam"` in `details`. The refusal includes the following byte
counts and locations.

- `header` starts at offset 0 and requires 12 bytes.
- `form` starts at offset 8 and requires the declared form size.
- `chunk_header` starts at the chunk offset and requires 8 bytes. Its
  available bytes stop at the declared form boundary.
  The reader checks each encountered chunk's payload and alignment padding against
  the declared form before applying the chunk count limit.
  An atom count above `max_atoms` still checks the length fields of at most
  `max_atoms` entries. A length that leaves too few bytes for the remaining
  entries is a format failure.

This workflow does not execute bytecode, inflate `LitT` literals, or decode
`Attr`/`CInf` external-term payloads. Complete coverage describes this static
chunk and table report; it does not establish that an Erlang runtime can load
or execute the module.
