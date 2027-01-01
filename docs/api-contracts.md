# Offline API contract inventory

`inspect_api_contract` / `rea inspect-api-contract` supports local OpenAPI JSON
(`format: "openapi-json"`, the default), OpenAPI YAML (`format: "openapi-yaml"`)
GraphQL SDL (`format: "graphql-sdl"`) and retained GraphQL introspection JSON
(`format: "graphql-introspection-json"`). No profile contacts endpoints.

`inspect-artifact` recognizes OpenAPI JSON by its top-level `openapi` version
and suggests `inspect_api_contract` even if the file has been renamed. Use the
dedicated reader to check the operations and see diagnostics.

For YAML input, pass `--contract-format openapi-yaml` on the CLI or
`format: "openapi-yaml"` in MCP. The filename extension does not select
the parser. The CLI's `--format` option controls output, so you can read a
YAML specification and return JSON:

```sh
rea inspect-api-contract ./openapi.yaml --contract-format openapi-yaml --detail complete --json
```

## OpenAPI JSON

The default profile reads one local OpenAPI
3.0, 3.1 or 3.2 JSON document; `openapi-yaml` reads the same declarations from
an equivalent YAML document. Both inventory operations declared under `paths`,
including those reached through same-document Path Item references. These facts
describe declarations. AsyncAPI, callbacks/webhooks, schema graphs, contract
diffs and traffic correlation are outside this version.

YAML is composed into a JSON-compatible shape before inventory. Anchors,
aliases and recognised tags are interpreted during composition. Comments
leave the declarations unchanged but contribute to the artifact digest.

For example, inspect a YAML document declaring `GET /notes` with
`operationId: listNotes`, then add a comment above the document and
inspect the same path again.

```sh
rea inspect-api-contract spec.yaml --contract-format openapi-yaml --detail complete --json
```

The `contract_id` and `operation_id` change. Filtering the new inventory
by the earlier `operation_ids` value returns no rows. Use the earlier
`operation_key` in the `operation_keys` filter to locate the same method
and path, then compare `declared_id` and the other reported fields.

A local tag the parser cannot resolve (for example `!custom`) is refused
with an `AnalysisInputError` instead of being inventoried: the tag may define
the value's meaning, so composing the document without it would report facts
the author did not write. Remove the tag or use a recognised one to inventory
the document.
Unlike JSON, a repeated mapping key is rejected instead of resolving
last-value-wins: YAML composition cannot express which declaration the author
meant. `source_coverage.duplicate_json_members` records `last-value-wins` for
JSON and `rejected` for YAML.

The OpenAPI importer follows same-document Path Item JSON Pointers. Sibling documents,
remote references and declared servers are never opened, and examples are never evaluated. OpenAPI 3.2 `query` and
`additionalOperations` follow the [Path Item contract](https://spec.openapis.org/oas/v3.2.1.html#path-item-object),
including case-sensitive additional HTTP method spelling.

## Select a useful answer

MCP defaults to a summary retaining the complete inventory. An optional view
returns selected facts immediately, taking precedence over `detail`:

```json
{
  "path": "/artifacts/openapi.json",
  "view": {
    "kind": "api-contract",
    "collection": "operations",
    "methods": ["GET"],
    "limit": 20
  }
}
```

`operations` supports exact `operation_ids`, `operation_keys`, `methods`,
`paths`, `declared_ids` and `states` filters. Filters combine by intersection;
empty arrays select nothing. `fields` chooses columns; identity, source pointer,
state and unknown reason remain. The other collections are
`path-item-references` (optional `reference_ids` and `states`; select
`["unresolved","malformed"]` to skip resolved references) and `diagnostics`
(optional `codes`), also with fields and offset/limit. The default page contains 64 rows.

Query a retained result with `inspect_analysis_view`. Set
`source.kind` to `retained-evidence` and `source.evidence_id` to the summary's
own ID or its `normalized_result.parent_evidence_id`. Both select the complete
result for typed views. The `evidence-json` view reads the exact record named
by the supplied ID.
These pages use immutable retained facts without rereading the specification.
Complete Evidence remains available through `get_evidence_bundle`.

The CLI returns complete Evidence inline when it fits the
[agent result budget](reference/limits-and-recovery.md#agent-result-budget).
Larger results can return a summary with `delivery` metadata. Pass
`--detail complete` if a script reads `normalized_result.operations`
directly. To select a page and save the full inventory, use a new bundle path:

```sh
rea inspect-api-contract ./openapi.json --detail summary \
  --view '{"kind":"api-contract","collection":"operations","methods":["GET"],"limit":20}' \
  --evidence_output ./contract.evidence.json --json
```

Later `rea inspect-analysis-view` can read that bundle through an exact
`evidence-file` source selection, even after the original specification is
unavailable. The CLI bundle contains the complete contract, so selecting
`summary.evidence_id` returns `invalid_request` on `source.evidence_id`.
If you saved the CLI reply as `reply.json`, use the parent ID to read
the GET operations again.

```sh
rea inspect-analysis-view "$(jq -c '{
  source: {kind: "evidence-file", path: .evidence_bundle.path,
           evidence_id: .summary.normalized_result.parent_evidence_id},
  view: {kind: "api-contract", collection: "operations", methods: ["GET"], limit: 20}
}' reply.json)" --json
```

Publication never overwrites an existing file. CLI preserves its
original path spelling in `caller_input_path`; analysis locations and MCP inputs
use absolute filesystem paths.

### Select one path when several share an operation

Suppose `/first` and `/second` both reference `#/components/pathItems/Shared`
and its GET operation declares `operationId: listItems`. Filtering by
`declared_ids` alone returns two rows. Both have the same `source_pointer`
of `/components/pathItems/Shared/get`, but their paths, operation keys
and operation IDs differ.

To select the declaration as used at `/second`, combine the declared ID
and path in the same view. Choose a fresh bundle path.

```sh
rea inspect-api-contract ./openapi.json --detail summary \
  --view '{"kind":"api-contract","collection":"operations","declared_ids":["listItems"],"paths":["/second"]}' \
  --evidence_output ./second.evidence.json --json
```

The view now has one match. Deduplicating by source pointer would lose
one of the two paths from the inventory.

## Identity, provenance and coverage

Each operation has an artifact-scoped `operation_id`, an exact method/path
`operation_key`, an optional `declared_id` from `operationId`, and its original
JSON Pointer. Keys can correlate exact declarations in a caller-selected pair
of revisions; they do not establish equivalence across unrelated APIs, renamed
path templates or runtime handlers. Declared IDs are not assumed unique.
The artifact includes the verified byte length, SHA-256 and selected path.

Malformed siblings retain usable declarations and diagnostics. Resolved Path Item
references include the immediate target pointer. Each operation uses the endpoint
path and the pointer of its actual declaration. Missing targets, cycles,
conflicting fields and external references leave adjacent inline slots unknown.
Missing and malformed paths are explicit, including the required OpenAPI 3.0
`paths` field. Source coverage describes this operation inventory and records
that full schema validation was skipped. Page exhaustion describes selected rows
only.

Structured transport userinfo credentials are excluded from reference URIs;
`credential_redacted` reports that change, and an ambiguous credential span leaves
the displayed reference unknown. Ordinary reference query/fragment text and
names are retained. Original bytes remain in the caller's artifact; complete
inventory Evidence does not embed the entire source JSON. Duplicate JSON members
use the shared parser's last-value-wins behavior, recorded in source coverage.

If decoding or validation fails after a verified read and before any operation,
reference, or diagnostic row is retained, the typed error keeps a compact
`file-snapshot-hash` observation with the exact path, digest and byte length.
Syntax diagnostics do not quote source JSON. Cancellation does not replace a
parser failure that has already completed.

When cancellation or the retained-facts limit stops OpenAPI traversal after at
least one operation, reference, or diagnostic row, that observation is
authenticated Evidence for the partial inventory rather than the hash. The
normalized result uses the same inventory shape, `source_coverage.status` is
`partial`, and only the examined rows are present. Reuse those rows with
`inspect_analysis_view`. A session that already retained the Evidence uses:

```json
{
  "source": { "kind": "retained-evidence", "evidence_id": "<evidence_id>" },
  "view": {
    "kind": "api-contract",
    "collection": "operations",
    "offset": 0,
    "limit": 64
  }
}
```

An inline record uses the same view with
`source: { "kind": "inline", "evidence": <complete Evidence> }`. Do not reread
the file to reconstruct the rows. A later hash is not substituted once this
Evidence is attached.

## Resource bounds and verification

The input file allowance defaults to 32 MiB and `max_file_bytes` can lower it.
A document above 32 MiB reports `details.refusal.kind: "fixed_ceiling"` and its
observed size. When a document exceeds a lower caller-selected allowance but
fits within 32 MiB, `details.limit.required_value` gives the observed size.
OpenAPI and GraphQL share a per-call `max_fact_bytes` allowance for estimated
retained facts. It defaults to 32 MiB and accepts 1 byte through 128 MiB.
The CLI spelling is `--max-fact-bytes`. On refusal, read `details.limit` and
raise this allowance for the next call if needed. Collection stops at the
first excess, so a complete required total is unavailable.

`max_alias_expansions` bounds YAML alias expansion for an
OpenAPI YAML document (default 100, up to 1,000,000); a document that shares an
anchor across more nodes than the budget admits is refused with `details.limit`
naming the parameter, so raise it rather than editing the anchors. Native JSON
parsing additionally checks available heap
against the shared representation-expansion estimate before decoding. The
shared JSON nesting limit is 1,000, including uninterpreted schema regions.
Capacity refusals are typed; reply paging does not increase parser allowances.

The committed [Petstore fixture](https://github.com/morluto/rea/blob/b7c8caedd4166e6032c49024cdc6fb1154f1a2df/tests/fixtures/openapi/README.md) is an
original document from the published application, replayed offline through
public CLI/MCP tests. These check advertised schemas, complete/selected parity,
retained paging, partial references, zero requests to a loopback reference
server and unchanged source bytes. They do not establish runtime endpoint
behavior or full OpenAPI conformance.

## GraphQL SDL, introspection JSON and operation documents

Select `format: "graphql-sdl"` for SDL, or
`format: "graphql-introspection-json"` for a retained introspection result:
either the standard response envelope (`data.__schema`) or a bare `__schema`
object. Introspection import reads only the supplied file; it never contacts
an endpoint or runs an introspection query, and the result stays an
incomplete view unless its provenance establishes completeness. Optionally
supply `operations_path` to one local document containing operations and
fragments with either schema format. Both MCP paths are absolute; CLI accepts
relative spellings:

```sh
rea inspect-api-contract ./schema.graphql --contract-format graphql-sdl \
  --operations-path ./queries.graphql --detail summary \
  --view '{"kind":"graphql-contract","collection":"references","limit":20}' \
  --evidence_output ./graphql.evidence.json --json
rea inspect-api-contract ./introspection.json \
  --contract-format graphql-introspection-json --detail complete --json
```

Collections are `types`, `fields`, `definitions`, `references`, `fragment-spreads`
and `diagnostics`. Each supports `fields`, `offset` and `limit` (default 64).
Exact batch filters include type/field/definition/reference IDs, type names,
`field_keys` such as `Query.viewer`, owning type names, binding/spread states
and diagnostic codes. Filters intersect; an empty array selects nothing.
Identity, source and applicable uncertainty fields always remain. Pages may
contain fewer rows than the requested limit to fit the view byte allowance.
Follow `coverage.next_offset` to continue. If one row exceeds the allowance,
select fewer fields or export the complete Evidence. Retained pages
and bundle-based queries use the same `graphql-contract` views without rereading
SDL or rebuilding its schema model.

Types and fields retain individual declaration occurrences, including extensions,
list/non-null wrappers, implemented interfaces and union member names. Operation
and fragment definitions own field references with aliases and parent-reference
IDs. Each reference links to a supplied SDL field occurrence, remains `model-only`
for a library-provided field such as `__typename`, or records an exact unknown
reason. Rejected schema construction keeps declarations but cannot supply trusted
bindings. Missing or duplicate fragment names remain explicit. Fragments are
visited once in their declared type scope and linked by spread edges; cycles
are never recursively expanded.

### Find references to an aliased GraphQL field

`field_keys` filters the `fields` collection. Passing it to `references`
returns `invalid_request`. To find uses of `User.name`, first run the
command above with this view and a fresh bundle path.

```json
{
  "kind": "graphql-contract",
  "collection": "fields",
  "field_keys": ["User.name"]
}
```

Copy the matching `field_id` from `summary.normalized_result.items` and
the `parent_evidence_id` from `summary.normalized_result`. Substitute them
for `FIELD_ID` and `PARENT_ID` below, using the same bundle.

```sh
rea inspect-analysis-view '{
  "source": {"kind":"evidence-file","path":"./graphql.evidence.json","evidence_id":"PARENT_ID"},
  "view": {"kind":"graphql-contract","collection":"references","schema_field_ids":["FIELD_ID"]}
}' --json
```

For a query selecting `viewer { label: name }` where `viewer` returns
`User`, the resolved row has `field_name: "name"` and `response_key: "label"`.
The alias changes the response key while the reference still points to
the same SDL declaration.

### GraphQL coverage and limits

The versioned `graphql-sdl-field-bindings-v1` and
`graphql-introspection-json-field-bindings-v1` profiles record the GraphQL
library version. They perform syntax parsing and schema construction for field
resolution; they do not establish whole-schema/operation validity, spread
applicability, reachability, authorization or endpoint behavior. Arguments,
defaults, descriptions, deprecations, directive behavior, enum value
inventory, federation composition and version comparison remain outside these
profiles.

Partial introspection stays explicit: an `errors` member beside the data
(including a malformed one), missing `mutationType`/`subscriptionType` root
members (explicit `null` still means the root does not exist), missing
`types`/`fields`/`inputFields`/`interfaces`/`possibleTypes`/`enumValues`
members, malformed or duplicate type and field entries, and referenced types
the result never declares each produce coverage diagnostics with partial
source coverage. A field declared more than once binds as
`ambiguous-field-declaration`, and selections beneath it stay
`ambiguous-parent-scope` instead of resolving against whichever declaration
the schema model kept. Declarations that are present remain available
even when the result cannot construct a schema model; operation bindings then
stay unknown instead of guessing missing definitions.

Every fact has a document role and SHA-256. SDL and operation facts carry
UTF-16 start/end offsets and parser token line/column addressing decoded
UTF-8 text, including an optional BOM, rather than byte positions.
Introspection schema facts carry a JSON Pointer into the supplied result
(`source_pointer`, with null text offsets) and `offset_units` records
`json-pointer`; duplicate JSON members resolve last-value-wins. The two files
are independently verified snapshots, not an atomic pair. Fact IDs identify
source occurrences; `field_key` separately supports exact name-based joins
and does not assert equivalence across revisions. CLI retains its auxiliary
path spelling in `caller_input_paths.operations_path`, outside semantic
identity, as well as its primary `caller_input_path`.

Malformed operation text retains the SDL inventory with partial coverage and a
source-located diagnostic. A primary parser refusal or later resource/cancellation
failure retains known source identities and available interpreted Evidence;
syntax diagnostics do not quote source text. Complete Evidence contains facts,
not original document bytes. An exhausted page never upgrades source coverage.

Each file has the same configurable maximum of 32 MiB. Facts from both files
share the call's `max_fact_bytes` allowance. Text and AST allocation are admitted
against available heap. The parser admits at most 262,144 lexical tokens and 65,536 comments per
document; subsequent iterative AST admission limits traversal depth to 128.
These are REA resource policies, not GraphQL language limits. Very deep input can
be refused by the parser before AST admission. Selected replies reduce transport
and retained queries reuse immutable facts; they do not avoid the initial parse.

If the runtime runs out of stack space or cannot represent the document,
`details.diagnostics` identifies the affected file role, the GraphQL library
step and the kind of runtime limit. `reported_limits` is null because the
runtime did not report a numeric limit. For a stack error, reduce nesting
in the affected file. For a size error, use a smaller complete document.
Changing the response detail or page size cannot reduce parsing work.

The committed SWAPI SDL is an unchanged public application fixture with provenance
in `tests/fixtures/graphql/README.md`. It supplies 53 types and 243 fields;
verification does not execute its API.

Large complete inventories can exceed the default MCP response budget even when
selected pages fit. Use `export_evidence_bundle` with a caller-selected local
path for complete retained Evidence, or CLI complete JSON/bundle publication.
A transport refusal does not erase a completed retained analysis. Narrow pages
and source coverage remain available on the same continuing connection.
