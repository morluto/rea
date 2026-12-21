# SQLite database snapshots

`inspect_sqlite_database` / `inspect-sqlite-database` inspects one explicitly
selected local SQLite database snapshot without an active native analysis
target. Use it to understand application storage, configuration or retained
database evidence. No separate SQLite installation is required.

This operation needs the native `DatabaseSync.limits` API, which REA's
supported Node.js 24.x (>=24.22.1) and 26.x (>=26.12.1) releases provide; it is
unavailable on the supported 22.x line. The worker verifies that capability
before querying the copied database.

`rea capabilities` reports `inspect_sqlite_database` availability and the
runtime requirement without opening a database. Unsupported runtimes show
`available: false`, `availability_code: "unsupported_version"`, and an upgrade
note while the inventory command still succeeds.

```sh
rea capabilities --json
rea inspect-sqlite-database ./application.sqlite --json
rea inspect-sqlite-database ./application.sqlite --table settings --column key --column value --row-limit 20 --json
```

```json
{
  "name": "inspect_sqlite_database",
  "arguments": {
    "path": "/artifacts/application.sqlite",
    "table": "settings",
    "columns": ["key", "value"],
    "row_limit": 20
  }
}
```

MCP paths must be absolute filesystem paths on the current host. CLI paths
resolve against the operator's working directory. Select a quiescent snapshot:
stop the writer or obtain a consistent database/WAL pair using the application's
backup workflow before inspection. A file copy of a live pair does not establish
an atomic SQLite snapshot, even if no change is detected during inspection.

## Find all SQLite snapshots in a directory

A single `inspect_sqlite_database` suggestion in `normalized_result.next_probes`
can cover several files. Directory inspection lists each suggested operation
once. To find the recognized databases, read the inventory occurrences.

```sh
rea inspect-artifact ./snapshots --detail complete --json |
  jq -r '.normalized_result.substeps[].evidence.normalized_result.occurrences[]?
    | select(.artifact_format == "sqlite") | .logical_path'
```

For ordinary files, these paths are relative to the inspected directory. A path
such as `app.asar/data/cache.db` identifies a member inside an archive. Extract
the member to a local file, then pass that file to `inspect-sqlite-database`.

For example, a directory containing `a.db` with an `accounts` table and
`b.db` with a `messages` table yields both paths and one suggestion.
Directory inspection has not queried either schema. Select each snapshot
separately to see which tables it contains.

```sh
rea inspect-sqlite-database ./snapshots/a.db --json
rea inspect-sqlite-database ./snapshots/b.db --json
```

## Returned evidence

Without a table selection, the default `schema_scope` is `inventory`: compact
table metadata and index, view and trigger names, without SQL declarations or
column details. Selecting a table defaults to `selected_table`, which expands
that table and its indexes and triggers. Explicit `schema_scope: "database"`
(or CLI `--schema-scope database`) expands all stored declarations and supported
columns. `schema.completeness` refers to the reported scope; omitted column
details are marked `not_requested`. SQL declarations retain the original text. Virtual and
shadow tables are identified as such; their supported metadata coverage is
reported. If a virtual table cannot be resolved, possible backing tables have
`kind: "unknown"` and an explicit limitation; their rows are refused. Unrelated
ordinary tables remain selectable. Schema inventory does not execute views,
triggers or arbitrary SQL.

The schema catalog is also a supported read-only row source. SQLite's
[`table_list`](https://www.sqlite.org/pragma.html#pragma_table_list) and
`table_xinfo` pragmas establish its row-source type and columns. Both the
canonical `sqlite_schema` spelling and the documented `sqlite_master` alias
resolve to it; the alias is the only alternative SQLite recognizes in every
schema, so the TEMP-only `sqlite_temp_schema` and `sqlite_temp_master`
spellings are not accepted for a non-TEMP database. The
[schema catalog](https://www.sqlite.org/schematab.html) has no self-entry for
`sqlite_schema`, so REA does not invent a declaration, SQL statement or root
page for it in `schema.tables`.

Rows are optional. `table` selects one exact ordinary-table name. `columns`
(CLI repeated `--column`) selects exact visible column names in the requested
order; omission selects all visible columns, including generated columns.
Unselected cells are not evaluated or projected. A selected virtual generated
column whose expression needs a function REA's connection lacks (extensions and
application functions are not loaded), or raises an SQL error for a sampled
row, is refused as `capability_unavailable`. The error names the table and
each failing selected column with SQLite's message, and recommends only columns
whose sampled values were read; stored and other generated cells stay readable. Malformed column-name bytes
cause a format refusal when all columns are requested. In inventory scope, an explicit valid subset can
still be sampled without decoding unrelated malformed column names.

An unavailable row source, including a `WITHOUT ROWID` primary key requiring an
application collation, is also refused as `capability_unavailable`. The error
retains the selected table and SQLite's reason without identifying unproven
dependencies or diagnosing file corruption. Such a source does not provide
readable-column recommendations. Omit `table` and select `schema_scope: "database"`
to read stored declarations without requesting rows; the application's supported
consistent export may be needed to obtain those values.

Column selection requires a
table and at least one name; empty-string identifiers are valid. SQLite counts
every projected name, including a repeated name, against its native
result-column capacity; a wider projection is refused as `resource_constraint`
with `resource: "capacity"`, reporting the selected count and this connection's
column limit. The selected database is readable and is not reported as
malformed; request fewer columns per call instead. `row_limit`
requires `table`, defaults to 20 and accepts positive safe integers. Samples
remain subject to the byte and worker resource limits below, regardless of row count. The result reports
the selected limit, returned count and whether more rows were observed.

On the CLI, use decimal digits for both `--row-limit` and
`--worker-timeout-ms`. For example, `--row-limit 02` requests two rows.
With `--json`, `--row-limit 0x2` and `--worker-timeout-ms 1e4` each
produce `VALIDATION_ERROR` before sampling. Look for `rowLimit` or
`workerTimeoutMs` in `fieldErrors[].path` and retry with `2` or `10000`,
respectively.

Use `normalized_result.rows.columns` to label each position in
`rows.values`. The table's schema can have a different column order or
even a different count. For example, given `scores(key TEXT PRIMARY KEY,
value INT)`, try this projection.

```sh
rea inspect-sqlite-database ./app.sqlite --schema-scope inventory \
  --table scores --column value --column key --column value --json
```

The schema entry for `scores` reports `column_count: 2` and `columns: []`
because column details were not requested. The row result still lists
`["value", "key", "value"]` and returns three cells per row. Converting
each row to an object keyed by column name would lose the repeated position.

Rows are read in a stated unique order reported as `rows.order`: `rowid` for
rowid tables, and `primary_key` for `WITHOUT ROWID` tables, reusing the
primary-key index's own direction and declared collation. `rows.row_offset`
reports the rows skipped before the window. Pass `rows.next_row_offset` as the
next `row_offset` (CLI `--row-offset`, requires `table`, default 0) to continue
an ordered sample. A `null` next offset means there is no continuation
offset. Check `rows.truncated` before concluding that the sample reached
the end of the table.

If columns shadow all three
built-in names (`rowid`, `_rowid_`, and `oid`), REA can use a declared
[`INTEGER PRIMARY KEY` rowid alias](https://www.sqlite.org/lang_createtable.html#rowids_and_the_integer_primary_key),
even when that column is outside the requested projection. A separately
indexed key, including inline `INTEGER PRIMARY KEY DESC`, does not name the
rowid. With no usable order, the first sample reports `order: "unspecified"`
and a non-zero `row_offset` is refused. Pages compose only while the reported
database and WAL SHA-256 match; re-inspecting a changed snapshot restarts the
sequence.
View, virtual-table and shadow-table row reads are unsupported.

### Distinguish repeated values from repeated rows

An ordered sample can return identical values on consecutive pages when
the selected columns omit the key. For example, suppose `events` has an
`id INTEGER PRIMARY KEY` with values 10, 90 and 100. The corresponding
`value` strings are `ready`, `ready` and `done`. With only `value` selected
and `--row-limit 1`, offsets 0 and 1 both return `ready`. Keep both rows.

To check the keys, read the same window with both columns selected.

```sh
rea inspect-sqlite-database ./app.sqlite --table events --column id --column value --row-limit 2 --json
```

The first two IDs are 10 and 90, but `next_row_offset` is 2. Use
`--row-offset 2` for the row with ID 100. Passing the first ID as
`--row-offset 10` skips past all three rows and returns an empty sample.

### Read more rows when the order is unspecified

Suppose `sample` has two rows, columns named `rowid`, `_rowid_`, `oid` and
`v`, and no primary key. Selecting only `v` still leaves the order
unspecified. With `--row-limit 1`, the result has `truncated: true` and
`next_row_offset: null`. Passing `--row-offset 1` returns `invalid_request`.

Request a larger sample from offset zero instead. For this table the
following call returns both rows with `truncated: false`. Use the new
sample on its own because the order across calls is unspecified.

```sh
rea inspect-sqlite-database ./application.sqlite --table sample --column v --row-limit 2 --json
```

### Recover stored values when a virtual column needs an application function

Suppose `sample` has two rows, stored columns `id` and `raw`, and a virtual
column `label` computed as `CASE WHEN id=1 THEN raw ELSE app_decode(raw) END`.
The application registers `app_decode` on its own connection. SQLite can
require that function when preparing a query that selects `label`, even
when the requested row would take the first branch.

In this example, selecting all columns with `--row-limit 1` returns
`capability_unavailable` for `label` at offset zero. Even offset 2, past
the last row, gives the same error. Keep the desired window and select
the readable columns listed in `remediation.action`.

```sh
rea inspect-sqlite-database ./app.sqlite --table sample --column id --column raw --row-limit 1 --row-offset 0 --json
```

The stored values remain readable. This projection leaves the computed
label unknown.

### Interpret cell values and snapshot identity

SQLite integers are decimal strings so every signed 64-bit value survives JSON
serialization. Real values retain their numbers; `"Infinity"`, `"-Infinity"`
and `"-0"` explicitly preserve infinities and negative zero through JSON.
Text returns the decoded string together with its bytes as hex and the database
encoding, preserving malformed text that the SQLite binding may replace for
display. Blobs use `hex`, while SQL NULL is a distinct tagged value.

Before grouping rows by text, compare `type`, `encoding` and `bytes_hex`.
For example, these three cells in a UTF-8 database demonstrate why neither
the displayed value nor the bytes alone identify a cell.

| SQLite expression         | Reported type | Displayed `value` | Stored bytes          |
| ------------------------- | ------------- | ----------------- | --------------------- |
| `CAST(X'FF' AS TEXT)`     | `text`        | `�`               | `bytes_hex: "ff"`     |
| `CAST(X'EFBFBD' AS TEXT)` | `text`        | `�`               | `bytes_hex: "efbfbd"` |
| `X'FF'`                   | `blob`        | No `value` field  | `hex: "ff"`           |

Only the second cell stores the literal replacement character U+FFFD.
The first contains malformed UTF-8, while the third holds the same byte
as binary data.

Database and existing sibling `-wal` files have separate original SHA-256 and
byte counts. The Evidence subject identifies the original database file;
the WAL identity is also necessary to interpret pending committed data. The
SQLite engine version is reported with the observed result. Neither digest is
a claim that the database is healthy, complete or trusted.

### When identical database files return different rows

Suppose a checkpoint saved an empty `settings` table and a later commit
inserted one row into the WAL. Two copies of the main file can have the
same `subject.identity.sha256` while only `paired.sqlite` has its matching
`paired.sqlite-wal` sibling.

```sh
rea inspect-sqlite-database main.sqlite --table settings --detail complete --json
rea inspect-sqlite-database paired.sqlite --table settings --detail complete --json
```

In the first result, `normalized_result.wal` is `null` and
`normalized_result.rows.returned_rows` is 0. The second reports a WAL
digest and returns one row. Both samples have `truncated: false`. Before
concluding that a row disappeared, check the WAL identity and whether
the acquisition included the matching sibling under the database's name.

## Source files and failures

REA copies the selected database and existing sibling WAL to an owned private
temporary directory before SQLite opens them. Source files are not opened by
SQLite, so its locks or shared-memory sidecars cannot modify the original
snapshot. Temporary copies and the owned worker are cleaned up on success,
failure and cancellation. Extension loading and schema trust are disabled.
Empty rollback journals and fully zeroed journal headers left by successful
`TRUNCATE` and `PERSIST` commits are accepted after stable identity checks.
Journal headers are checked both before and after acquisition; unchanged file
metadata alone does not establish that a journal remains inactive.
Other retained rollback journals are refused because recovery is outside this
profile. Journal files are never modified or copied into the worker snapshot.

A provider admits at most two inspections through acquisition, worker execution
and cleanup. Additional requests receive a typed capacity error before reading
files or creating workers; retry after an active inspection finishes. This
bounds simultaneous input buffering and private snapshot/worker counts.

The database and WAL together are limited to `producer_limits.input_bytes`,
default 2 GiB (CLI `--producer-limits '{"input_bytes":4294967296}'`). The
snapshot is copied to private disk, so raising it costs disk, not memory, and
applies on the next call without restart. SQLite values/records,
SQL statements and the complete worker JSON reply each have a 16 MiB limit.
Schema names count by their returned JSON text, including escaping, for UTF-8,
UTF-16le and UTF-16be databases. Internal raw-byte lookup keys do not consume
the reply allowance; exact name identity still comes from those stored bytes.
Actual row byte/hex expansion still counts toward the reply.
The owned worker has a 256 MiB JavaScript heap limit and defaults to a 30,000 ms
deadline. Select optional MCP `worker_timeout_ms`, or CLI
`--worker-timeout-ms <milliseconds>`, to change the budget for that call. Values
must be integer milliseconds from 1 to 2,147,483,647 (the runtime timer range).
It covers worker startup, queries and reply writing, **not** DB/WAL snapshot
acquisition, final reply reads, cleanup or delivery. Allow corresponding headroom
in the MCP client's whole-call deadline; increasing only that deadline does not
change the worker budget. No server restart is needed.

The result's `worker_timeout_ms` reports the actual parent-supervised budget,
including the default, and Evidence without it is malformed. Explicit input selection is also
retained in Evidence parameters; omission stays omitted. Completed observations
retained under cancellation or cleanup failure keep the same budget facts.
Timeout errors name the selected milliseconds, exact CLI/MCP controls, and
cleanup-before-retry requirements. Incomplete cleanup remains a blocker even
when a larger budget is available.

For example, `rea inspect-sqlite-database ./application.sqlite
--worker-timeout-ms 60000 --json` selects 60 seconds; equivalent MCP input is
`{"path":"/artifacts/application.sqlite","worker_timeout_ms":60000}`.

SQLite native allocations are separate from the JavaScript heap;
overall native heap and total resident memory are not capped. Row limits do not
override these byte and resource limits. Resource-limit failures do not return
an incomplete schema as successful complete evidence.

If the combined database and WAL exceed the snapshot budget, the refusal is a
`resource_constraint` and reports both the effective byte limit and the exact
observed combined size as a decimal string. `details.limit` names
`producer_limits.input_bytes` with its effective value and default; raise it to
at least the observed size on the next call. Alternatively, create a smaller
consistent offline snapshot containing only relevant data through the
application's supported export workflow. A generic backup or copy does not
guarantee a smaller result; REA does not truncate or modify the selected
source.

On hosts that cannot address the derived WAL or rollback-journal path for a
long selected database name, REA reports that the SQLite capability is
unavailable. It does not assume an inaccessible sidecar is absent. Use the
application's supported consistent offline export or copy workflow to place
the complete known file set at a shorter path.

`inspect_sqlite_database` is an agent-budget operation. With `detail` omitted,
the CLI and an MCP session that retains Evidence and offers
`inspect_analysis_view` return complete Evidence inline when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget),
which defaults to 32,768 compact JSON bytes. Larger results include
`delivery` facts and return a summary when it also fits: database and WAL
identity, engine, encoding, schema scope and object counts, and the selected
row window (table, column count, returned rows, order and next offset) without
cell values. When the summary is withheld, the CLI prints the delivery facts
and MCP returns `resource_constraint` with its paging call at
`details.reported_limits.agent_budget.next`. Follow `delivery.next` when
present to page the complete Evidence through `inspect_analysis_view` kind
`evidence-json` without reopening the database. Its offsets page the retained
result, while `row_offset` selects new database rows.
`--detail complete` / `detail: "complete"` requests the full Evidence inline
even when it exceeds the agent result budget; the MCP transport limit still
applies. Other MCP sessions deliver complete Evidence within that limit.

The CLI accepts `--detail summary --evidence_output /absolute/path/sqlite.json`
to retain the complete Evidence in a bundle of your choosing and print the
summary. An MCP server without Evidence retention refuses explicit summary
before scanning and returns complete Evidence when `detail` is omitted.

A cancellation received after the worker has completed does not erase the
completed observation. If subsequent private-root cleanup fails, the error
retains the completed Evidence and the resource owner for cleanup retry. MCP
records that Evidence before delivering the error, which carries its retained
evidence ID for later retrieval or export.

If a worker fails and cleanup remains incomplete, the error retains the original
cancellation, timeout, diagnostic overflow or memory failure. Successful cleanup
retry restores that failure's classification; it does not make the inspection
successful.

If `inspect-sqlite-database --json` reports `unsupported_target` for a
damaged header, check `details.failure_kind`. A file shorter than 100 bytes
whose bytes match the start of the 16-byte `SQLite format 3` signature
(including its terminating NUL) reports `truncated`, even when the file ends
inside the signature. SQLite needs a 100-byte header; `details.available_bytes`
and `details.required_bytes` give the observed and required sizes. Appending
zero bytes to a complete signature until the file holds 100 bytes produces a
`malformed` header. Retrieve the complete snapshot before retrying.

Changed input identities, special files, malformed databases, unsupported
formats and resource failures are reported as errors with the selected path and
meaningful reason. Worker resource refusals expose the caller-selected file in
`details.diagnostics.selected_path`. Encrypted databases, database repair, arbitrary SQL,
cross-database queries and live capture are outside this inspection's coverage.

## Compatibility verification

Run `npm run test:sqlite` after changing the SQLite adapter or its shared
process, filesystem, CLI or MCP boundaries. It prepares the compiled runtime
and runs SQLite service, snapshot, inspection, cleanup and public CLI/MCP
tests. Directory-based selection includes new SQLite service and boundary
tests automatically. `npm run test:sqlite:run` runs the same cases when the
compiled runtime and generated test artifacts are already current.

The reusable SQLite CI workflow consumes the shared build artifact and tests
Node 22.x unavailable-runtime diagnostics, the repository-pinned 24.x release,
and the latest 24.x and 26.x releases; `.github/workflows/sqlite-runtime.yml`
owns the exact versions. The repository-pinned runtime also runs the full
suite. CI's required gate waits for every selected
SQLite matrix job; a failed, cancelled, skipped or missing selected lane blocks
the gate. Workflow changes themselves select the build and compatibility lane.

PR checks run against GitHub's merge with the current base branch. A later
change to `main` can introduce failures outside SQLite; inspect the failing
job and recheck the updated merge before treating an earlier green run as
current verification. Compatibility checks detect regressions, but cannot
guarantee that an arbitrary future upstream change remains compatible.
