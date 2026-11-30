# Cross-layer JavaScript application workflows

REA derives a complete reachable feature trace from one authenticated JavaScript
Application Graph and compares two authenticated graph versions. The MCP tools
are `inspect_analysis_view`, `trace_application_feature`,
`trace_javascript_semantics`, `compare_application_versions`,
`compare_source_to_bundle`, and `compare_javascript_export_shapes`; their CLI
equivalents use the same names with hyphens. `inspect_analysis_view` projects a
summary, module page, typed module references, or one module from already completed application
Evidence; it does not walk relationships.

`inspect_analysis_view` also projects retained `inspect_binary_layout`
Evidence. The graph workflows consume application Evidence from
`analyze_javascript_application` or `reconcile_javascript_runtime`.
[Historical source comparison](#historical-source-to-bundle-comparison) also
uses a graph from `import_reference_source`. The workflows operate on recorded
inputs. Static artifact observations, passive runtime observations,
relationship inferences, and unknown or unavailable facts retain their original
graph authority.

`analyze_javascript_application` Evidence retains the structural JavaScript
Application Graph and a separate semantic relation graph bound to the same root
artifact digest and structural graph ID. Semantic tracing requires the semantic
relation graph and reports when it is unavailable rather than treating missing
data as an empty graph.

Worker progress reports the source path and last observed parse, static,
semantic, projection or transfer stage. These notifications do not measure
stage CPU/time or establish the root cause of a slow or incomplete analysis.
Semantic projection limits bound retained output, not upstream analysis work.

Explicit TypeScript `import type` and `export type` declarations remain source
facts and do not create runtime import or export relationships. Type export names
are reported separately from value export names. Inline `type` specifiers can
leave an empty import or re-export with side effects under
[`verbatimModuleSyntax`](https://www.typescriptlang.org/tsconfig/verbatimModuleSyntax.html);
REA retains those dependency candidates and reports the unavailable compiler
options rather than assuming the dependency is erased.

The semantic graph wire format stores shared non-location provenance once in
its required `evidence_contexts` table. Each node, relation, fingerprint, and
unknown retains its exact `evidence.location` and names the owning context with
`evidence.context_id`. This is a breaking representation change: consumers
reading fields such as `evidence.authority` must look up the context by ID and
combine its fields with the fact's location. Semantic trace results include the
canonical context subset referenced by their returned facts, so those facts
remain self-contained in the response.

Content-deduplicated module references match every retained observation path.
A path-filtered reference reports the caller-selected path while keeping its
shared node identity. Item selection also accepts any retained path when it
identifies one module; if several module kinds share that path, select the
reported `node_id`. Node-ID selection uses the stable representative path.
Exported symbol bindings reuse the `javascript-module` kind but name one export
of their owning module, so module pages, items, and summary counts include only
module units and an exported module never becomes an extra path candidate.

## Retained module facts

For canonical identities and retained source-range counts, query the existing
`inspect_analysis_view` tool with a typed module-reference projection:

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "ev_ACTUAL_PARENT_ID"
  },
  "view": {
    "kind": "javascript",
    "collection": "modules",
    "projection": "references",
    "where": { "path": "main.js", "kind": "javascript-module" },
    "offset": 0,
    "limit": 16
  }
}
```

Replace the parent ID with the actual analysis summary's `parent_evidence_id`.
Filters match exact retained paths and kinds. Omission includes all values;
`path: null` selects an unavailable path and `path: ""` selects a recorded empty
path. Multiple identities can share a path. The default offset is 0 and limit
is 64; follow `coverage.next_offset` for later matching rows in retained order.

Set `where.imports_node_id` to a module's retained `node_id` to list modules
with a direct imports edge to it. Each importing module is listed once, even
when several bindings link the same pair. Path and kind filters apply to
the importing module. Results cover only the retained graph.

For example, suppose only `main.js` imports `dep.js`. First select
`where: { "path": "dep.js", "kind": "javascript-module" }`. Copy the
`node_id` from the matching row in `normalized_result.rows`. Replace
the entire `where` object with `{ "imports_node_id": "<copied node_id>" }`
on the same parent to find `main.js`. Keeping `path: "dep.js"` would ask
whether `dep.js` imports itself and return an empty page here.

A filename in `imports_node_id` returns `invalid_request`. A well-formed
node ID absent from the parent instead returns an empty page, so verify the
target in that parent before interpreting `coverage.total: 0`.

Each row contains its `node_id`, kind, path, canonical identity, retained
source-range observation count, and distinct supporting authority/state/confidence
combinations in `basis`. These counts do not prove unique reference sites or
runtime loading. Use the existing module item view with the row's `node_id` for
exact source ranges and complete observations. The result retains parent/query
Evidence identity, artifact identity, limitations and unknowns. `source_coverage`
keeps selected/unselected sources, graph coverage and unknown counts separate
from page exhaustion; an exhausted or empty page cannot prove absence from an
incompletely analyzed application. CLI `inspect-analysis-view` reads the same
request from a JSON file; portable input uses `source.kind: "inline"` with the
complete parent Evidence.

## Retained file and native facts

Call `analyze_javascript_application` with `detail: "summary"` and omit
`view`. The producer accepts only `javascript-routes` as a view. Use
`inspect_analysis_view` for `javascript-facts` and `javascript-fact-groups`.

When the reader is loaded and the response has room, the second MCP text
block contains a JSON `example`. Pass that object's `name` and `arguments`
to the MCP client to read root package metadata. Keep `arguments.source`
and change `arguments.view` to ask a different question.

The example filters for `where.kinds: ["package"]`. If it returns an empty
page, keep `where.paths: ["package.json"]`, remove `where.kinds` and set
`property_keys: ["text_status", "operation"]`. An `artifact` row with
`text_status: "outside-analysis-scope"` means REA inventoried the manifest
but skipped its contents. An `unknown` row can identify the operation
`select-javascript-sources`. Add `package.json` to `source_paths`, rerun
the analysis and query the new parent for package metadata.

If the client shows only structured content, use
`normalized_result.parent_evidence_id` for the complete analysis. The
top-level `evidence_id` identifies the summary itself.

Read metadata, native inventory and unavailable processing scopes directly from
retained application observations:

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "ev_ACTUAL_PARENT_ID"
  },
  "view": {
    "kind": "javascript-facts",
    "where": { "paths": ["package.json", "build/Release/addon.node"] },
    "property_keys": [
      "name",
      "version",
      "bytes",
      "availability",
      "operation",
      "analysis_status"
    ],
    "offset": 0,
    "limit": 32
  }
}
```

Each row preserves its node identity, observation ID, source-map reference and
original Evidence, including location, authority, confidence, coverage and
limitations. `property_keys` selects exact retained property names; absent keys
stay omitted and retained null values stay null. An empty list requests only
identity/provenance. Observations are not merged into a single asserted fact.
When property names are unknown, opt into
`include_available_property_keys: true`. Each returned row then lists its
original `available_property_keys`, without unselected values; combine this with
`property_keys: []` for discovery only. The default is false, so known-field
reads do not pay for field inventories. Keep node/observation IDs paired when
combining rows; location-related observations need not belong to the same node.

`where.paths` compares exact Evidence `artifact-path` values or `source-range`
sources. Empty query strings remain valid selectors, though current location
contracts require nonempty paths/sources. It does not inspect display labels or a
property named `path`, normalize URLs, or reopen files. Omission includes unknown
locations; an empty list matches none. Optional `where.kinds` filters original
node kinds, with an empty list likewise matching none. Multiple locations of
shared content remain separate rows with the same canonical node identity.

These rows select application-graph observations. Semantic relationships and
semantic unknown records remain in complete parent Evidence and trace tools.

`where.properties` additionally selects exact retained property values, such as
`[{"key": "operation", "values": ["send"]}]`. Every listed key must be retained
with one of its JSON scalar values; a missing key or non-scalar value never
matches, and `values: []` matches none.

To count distinct values instead of paging observations, use
`javascript-fact-groups` with the same `where` and the property names to group
by:

```json
{
  "kind": "javascript-fact-groups",
  "where": { "paths": ["preload.js"], "kinds": ["ipc-channel"] },
  "group_by": ["operation", "channel"]
}
```

Each row reports one distinct combination with its `observation_count` and
`node_count`. A missing key is omitted from the combination, distinct from a
retained null such as an unresolved dynamic channel. Rows are ordered by the
canonical JSON of their values; the default offset/limit is 0/256 and the page
total counts distinct combinations. When every grouped value is a present JSON
scalar, read that group's observations, with provenance, through
`javascript-facts` and the same `where` plus matching `where.properties`.
`where.properties` cannot select array, object or missing values, so read
such groups by paging `javascript-facts` with the same `where`.

`javascript-facts` follows retained node and observation order with a default
offset of 0 and limit of 64. Follow `coverage.next_offset` to page either
view. `javascript-facts`, `javascript-fact-groups`,
`javascript`, and module `page` views size pages using the analysis-view byte
budget and may end before `limit`. An oversized row or required page context is
preserved for transport delivery, with at most one row per page. Empty or
exhausted pages remain empty. Selected filters and source coverage stay intact.
The `javascript-facts` total counts matching retained observations.
Both views report caller selection and application or semantic coverage
in `source_coverage`. An empty or exhausted page does not establish absence
outside examined coverage. Complete source Evidence remains available through
export. CLI `inspect-analysis-view` and portable Evidence use the same contract
and application implementation as MCP.

## Feature tracing

Select one literal seed kind: node ID, route, string, API, IPC channel, module,
or native export. A `string` seed defaults to `match: "contains"` (literal
substring). All other kinds default to `match: "exact"`. Both modes ignore
case unless you set `case_sensitive: true`. Regular expressions and executable
predicates are not accepted.

For the [CLI example](#cli-and-verification) below, a `module` seed with
`value: "MAIN"` misses `main.js` unless you set `match: "contains"`.
With `value: "MAIN.js"`, the default exact match finds both a
`javascript-asset` and a `javascript-module` for that file. In
`normalized_result`, `coverage.total_seed_matches` counts matching graph
nodes. Check `seed_matches[].kind` to distinguish them.

The trace includes all matching seeds and the complete graph reachable in
the selected direction.
`both` follows relationships in either direction, except that a container
reached through `contains` from one of its children only leads further up its
containment chain, so a shared asset or artifact root does not pull in its
other children.

To find both ends of an Electron IPC channel, follow the edges **into**
the channel. For example, analyze `website/public/examples/notes-electron`
from the repository and use these fields alongside `application` in the
trace request.

```json
{
  "seed": { "kind": "channel", "value": "notes:export" },
  "direction": "incoming"
}
```

The seed matches one `ipc-channel` node. Both the caller's `invokes` edge
and the handler's `handles` edge point to that node. With `outgoing`, the
same seed matches and coverage is still `complete-within-source`, but the
trace has no edges. Switch to `incoming` or `both` before concluding that
the graph lacks a handler.

When a string seed has no application match and the supplied Evidence has a
semantic graph, `semantic_discovery` lists matching retained semantic node
labels and direct string call arguments using the same matching mode and case
rules. These are candidate starting
points, not application trace matches. Its graph coverage and total describe the
retained graph; missing or partial source coverage cannot establish absence.
Results follow retained node order and default to offset 0 and limit 64. Supply
`semantic_page` and follow `next_offset` for further matches. Use a returned
`trace_seed` with the same application Evidence and `trace_javascript_semantics`
to examine relationships from that node.

Only `string` seeds trigger this semantic fallback. Other seed kinds can
still match labels in the application graph. In the Notes example above,
the `channel` seed matches `notes:export` with `basis: "label"` and
`field: "observations[0].label"` in `normalized_result.seed_matches`.
If a channel name yields no matches, switch to a `string` seed with
`match: "exact"` to search for the same literal beyond channel nodes.

The result contains the matching basis, complete reachable subgraph, terminal
paths, authority summaries, and native handoffs. A bidirectional trace of a
large application can exceed one MCP response. Over MCP, pass
`view: {"kind":"summary"}` or a `feature-trace` page of `paths`, `nodes`,
`edges`, `seed_matches` or `native_handoffs` to retain the complete trace in
the session and return only selected rows with the trace's identity and
coverage. Page the retained trace with `inspect_analysis_view`; pages fit the
analysis-view page byte budget, so a page may end before `limit` and continue via
`coverage.next_offset`, while a single row exceeding the budget returns on its
own for transport delivery. An oversized complete reply offers its first `paths`
page as a ready-to-call continuation.
See [MCP contracts](../../reference/mcp-contracts.md) for filters. A handoff binds
the exact native artifact digest and requested exports from the application
graph. Trace direction selects the reachable addons; requested
exports for each selected addon come from the complete supplied graph, so an
outgoing trace does not discard an incoming export association. Existing Hopper
or Ghidra Evidence is linked only when its subject digest
matches exactly. Otherwise the result recommends provider-neutral follow-up
tools and reports `requires-provider-analysis`; it never starts or switches a
provider implicitly.

A handoff requires the add-on's exact content identity. Unavailable unpacked
companions remain visible in the trace graph with their canonical path,
availability and container-backed Evidence. They yield no actionable handoff
until their bytes are available and the application is reanalyzed; the archive
digest does not identify the missing add-on. An empty handoff list does not prove
that the trace contains no native components. Source partial coverage remains
visible independently of handoff eligibility.

## Semantic relation tracing

`trace_javascript_semantics` queries the authenticated companion graph without
rereading mutable files. A seed may identify a semantic or application node,
literal, function fingerprint, property, endpoint, event, or boundary field.
For a recovered parse, coercion, or validation boundary, its field value is the
static operation's method name (for example, `Number`).
When a recovered boundary call directly supplies a scalar binding, the graph
connects the boundary to that binding; unresolved boundary calls remain
candidates. A boundary nested inside another expression or compound assignment
does not establish a direct result binding.
The query declares backward provenance, forward influence, callers, or
ownership and can restrict admitted relation kinds. REA returns every matching
seed and its complete reachable subgraph within the admitted graph. Callers
do not choose node, relation, depth, function, module, seed-match, or page
budgets. Extraction limits and unknowns can still leave coverage partial.

A backward trace can be `ambiguous` even when the particular dependency
you need is resolved. For example, start from the `mode` binding in:

```js
const config = { mode: "strict" };
const { mode } = config;
config.mode = "loose";
```

With a `semantic-node` seed for that binding and
`direction: "backward-provenance"`, the default trace also reaches the
later write through the shared property slot. To check just the binding's
source slot, add `"allowed_relations": ["destructures"]` to `query`.
The filtered trace reports `found` with one resolved relation. It excludes
the `defines` edges and the literal, so keep the original trace when you
need to inspect values too.

The extractor covers lexical definitions and reads, literal seeds, static
property slots, object reads/writes/spreads/destructuring, closure captures,
uniquely resolved local calls, argument/return flow, and explicit Promise
construction, chaining, aggregation, await, return, assignment, and
detachment. It also recovers static candidates for EventEmitter
registrations/removals and dispatch, Node timers and cancellation handles, asynchronous
`node:child_process` creation and ownership, configuration sources and direct
defaults, request construction and response consumers, parse/coercion/
validation boundaries, and built-in resource acquisition/release.

For `net.connect` from `node:net`, compare the `call-site` nodes with
the `acquires` relations in `normalized_result.semantic_graph`. For
example, `net.connect({ host: "example.org", port: -1 })` retains the
call site but has no acquisition because the literal port is invalid.
Changing the port to either `443` or `process.env.PORT` produces a
`resolved` acquisition in this example. The resolution identifies the
resource operation. It does not establish that the environment supplied
a valid port or that a connection succeeded.

For a `spawn` imported from `node:child_process`, check the order of
option spreads before relying on a literal `stdio` value. With an unknown
parameter `options`, `spawn("tool", [], { stdio: "inherit", ...options })`
can override that value. In `normalized_result.semantic_graph`, the
`child-process` node has `properties.stdio_mode: "dynamic"` and its
`connects-stdio` relation is a candidate. Moving `...options` before
`stdio: "inherit"` gives mode `inherit` and a resolved relation.

Calls without a listener are omitted only for a proven native Node.js
EventEmitter receiver with an unchanged listener contract. Replaced methods,
escaped constructors and changes through shared module exports retain a
candidate operation instead. An unawaited dynamic import is a Promise, not a
module namespace.
For `fs/promises.open`, a binding receiving the Promise is distinct from one
receiving the awaited FileHandle. Awaiting the Promise later does not replace
the original binding, but `h = await h` can replace it with the FileHandle.
Receiver writes can therefore retain a candidate release and its ownership
ambiguity; a still-known Promise has no direct FileHandle release. Acquisitions
remain retained, and unknown loader authority keeps its existing candidate tag.
Reassignments connect retained right-hand reads to the binding or property
write. Compound assignments also retain the previous-value input; logical
assignments keep conditional inputs as candidates. These edges describe
influence without evaluating arithmetic or establishing execution order or the
resulting value. Deferred callback bodies do not become inputs to the enclosing
assignment. Computed method keys belong to the enclosing callable; parameter
defaults and method bodies belong to the method. Uncertain later property reads
remain opt-in through `include_ambiguous_dynamic_edges`.

Destructuring retains dependencies from the source slots proved at the time
of the read. A later write does not replace an earlier proved dependency.
After a nested pattern is proved to receive a nullish value and throw, later
bindings in that pattern retain candidate paths with no proven initializer.
If the selected slot is known to be undefined, the proof includes the nested
pattern's default initializer.
A numeric key in an object pattern selects a named property directly.
Nested array patterns can preserve dependencies for later bindings when
element selection is known and iterator closing cannot invoke a return hook.
Holes, accessors, and unknown iteration keep the affected dependencies
uncertain.

For example, `const config = ["original"]; const [selected] = config;`
produces a resolved `destructures` relation from slot `/0` to `selected`.
Insert this write before the destructuring declaration:

```js
Object.getPrototypeOf([][Symbol.iterator]()).next = () => ({
  value: "other",
  done: false,
});
```

The write changes the shared array iterator even though it never names
`config`. In `normalized_result.semantic_graph.relations`, the same
dependency now has `resolution: "candidate"`. The literal in slot `/0`
alone cannot establish the value bound to `selected`.

Binary, logical, unary, template, conditional, and sequence expressions retain
`influences` edges from supported immediate inputs to the result, then to a
direct declaration, assignment, call argument, or return. These are static
dependencies, not aliases or proof that the expression executed; conditional
operands and logical-assignment writes carry `conditional: true`. Unsupported
operand dependencies, unmodeled receiving containers, dynamic call results,
and sequence side effects remain unknown. An applicable
unknown makes the trace status `partial` when no applicable ambiguity takes
precedence, even when a seed was found. Literal
operator operands, direct call arguments and directly returned scalar literals
can also be seeds. Older graphs that only recorded a call-site literal remain
searchable. The offered per-file node capacity also bounds the producer's
expression and operand collections before graph projection.
Expression nodes and unknowns share the existing per-file graph admission
budgets; omitted facts make graph coverage truncated and the trace partial.
A relevant unknown makes the trace `partial`; inspect the returned unknowns.
Retained
graphs without `influences` edges remain readable but do not gain edges until
the application is analyzed again.
Global timer, `fetch`, `WebSocket`, `JSON.parse`, and coercion calls receive
these built-in effects only when the file has no visible possible write to that
global, including a computed write through a global object. The check does not
evaluate order or reachability, so a later or guarded polyfill write also
removes the resolved effect.

Local callback candidates do not establish a complete target set when a
conditional write may leave a parameter, catch binding, or uninitialized
variable unchanged. These calls retain candidate edges and dynamic uncertainty;
default traces remain ambiguous with partial coverage. Opt into
`include_ambiguous_dynamic_edges` to traverse the candidates. Proven preceding
unconditional assignments, including writes dominating a read in the same
conditional block, can resolve a target; later writes do not replace an
earlier read or captured alias. Unproved ordering across branches or function
activations remains conservative. Returned-reference effects use the same
read-position facts as call resolution.

Returned-reference effects share one property-projection state per source read.
When several paths reach that read, differing keys at the same depth become
wildcards; differing depths become an unknown-depth selection. This retains a
conservative superset of the represented local targets rather than enumerating
every alias history or dropping paths at a query cap. It can add possible effects,
including for finite projection cycles. Static limitations disclose this loss of
precision; semantic graphs retain `dynamic-property` unknowns at the affected
callee coordinates, and captured web bundles identify the affected script keys.
These candidates do not prove runtime calls or mutations. Existing source-worker
and result-admission limits still apply.

Mutation tracking covers explicit member assignments, updates, deletion, and
loop assignment targets, including the supported local aliases and shared
nested references. Calls conservatively invalidate exposed mutable references;
callee bodies and built-ins such as `Object.assign`, `Reflect.set`, and
`Reflect.deleteProperty` are not interpreted to establish exact post-call
values. This uncertainty does not prove that a call actually mutated a value.
Interprocedural aliasing beyond the supported call-site references remains
outside this mutation pass.
For process configuration, only known environment value slots and canonical
argument indexes are treated as primitive when passed to calls. Unknown or
inherited selections can expose a mutable prototype, so later reads of that
configuration container retain uncertainty; earlier top-level reads and unrelated
configuration containers remain independent.

Function fingerprints commit normalized syntax, control-flow shape, relation
shape, literal sets, arity, and detected effects without using local names or
source offsets. Function-local directive literals contribute their values while
preserving escape spelling: `"use\x20strict"` differs from `"use strict"`.
Quote style, formatting, and local names remain normalized. Equal duplicate
fingerprints remain ambiguous.

For example, `function first(x) { return x; }` and
`function second(y) { return y; }` can share a fingerprint. A
`trace_javascript_semantics` query with `seed.kind: "function"` and their
`fingerprint_sha256` returns both IDs in `seed_node_ids` with status
`ambiguous`. To trace one definition, locate the intended function in
`normalized_result.semantic_graph.nodes` by name and source location.
Set `query.seed` to `{"kind":"semantic-node","node_id":"<copied node_id>"}`
and reuse the same analysis Evidence. This selects one starting node while
preserving any uncertainty in its relationships.

Fingerprints are static candidates, not behavioral-equivalence proofs or a
version-independent identity. Re-analyze affected sources and obtain new seeds
after analyzer corrections; previously retained Evidence remains queryable using
its original component commitments. Dynamic
calls/properties/names, parser recovery, unresolved handles, and unsupported API
shapes stay explicit unknowns; a missing relation is never reported as proven
behavioral absence.

Semantic relations use static-inference authority. `resolved` means the static
target identity was unique within admitted analysis; it does not mean the path
executed. Candidate edges are excluded by default, require explicit opt-in, and
keep the result ambiguous. An exact edge may still be present when other
possible dependencies make the overall trace ambiguous. Runtime Evidence can
later corroborate an exact
mapped candidate, but structural reachability, semantic influence, runtime
observation, and causal proof remain separate claims.

Semantic literal nodes keep their complete value in `properties.value`; literal
queries match that field. Call-site nodes also retain direct scalar arguments in
`properties.arguments`, with source argument indexes; literal queries can start
at those call sites. These are syntactic facts, not runtime values, and an index
after a spread is not necessarily the runtime argument position. Nonliteral
arguments and values not representable in JSON are omitted. The primitive byte
bound and the worker transfer record ceiling can also omit direct values; the
call-site unknown reports the applicable limit. String labels use
`string literal` when that is
shorter than the complete JSON value. A literal's `identity.role_key` commits
its canonical JSON value as `value-sha256:<digest>` when the digest key is
shorter; smaller values keep their existing JSON key. This keeps large values
out of identity and display metadata without expanding short values or
truncating their Evidence.

Use IDs returned by the selected parent
graph and read literal values from `properties.value`, rather than decoding
role keys or labels. Previously stored graphs and their original IDs remain
valid inputs.

Endpoint observations keep their value in `properties.value`. When
`properties.resolution` is `partial`, that value is the unresolved source
expression without URL userinfo, with an identity distinct from an exact
endpoint of the same text.
Semantic request and response nodes keep their endpoint in `properties.endpoint`. Endpoint
lookup identities are preserved independently of the primitive-value lattice's
byte budget. An oversized normalized literal can become unknown while the same
string remains an exact endpoint for tracing and comparison. Endpoint
identity keys use `value-sha256:<digest>` over the canonical JSON string when
that is shorter, or when the original value starts with the reserved digest
prefix. Other short endpoint keys remain unchanged. Endpoint labels use the
shorter of the exact value and `<kind> endpoint`; semantic request/response
labels use the shorter of the endpoint and operation method. These labels are
display metadata, not endpoint lookup values.

Use IDs from the selected graph and read the complete endpoint properties;
previously stored graphs still support their original IDs. Literal endpoint
search, semantic tracing, and version comparison use the preserved values.

Event and listener nodes likewise preserve the complete event name in
`properties.event_name`. Event role keys use the same reserved-prefix string
digest rule, scoped to the emitter; repeated registrations, removals, and
dispatches keep one event per exact emitter/name pair. Class `this` receivers
have separate instance and static candidate families. Possible local bases,
including conditional bases, connect matching sides; a shared unknown external
base does not connect unrelated classes. Member arrows inherit their side,
while computed keys, decorators and heritage use the enclosing receiver.
All `this` identities remain incomplete, with candidate relations and explicit
event unknowns. Receiver rebinding and external/cross-file inheritance remain
unresolved. New analyses change class `this` event IDs; select fresh graph IDs.
Long event labels use
`event`, and listener labels use the shorter of `<method>:<name>` and
`<method>:listener`. Dynamic names remain `null` with explicit uncertainty. Query
the preserved name or select IDs from the parent graph. Previously stored graphs keep their
original IDs and remain valid trace inputs.

Empty string event names remain exact identities and can be selected with an
event seed whose `name` is `""`. A property seed selects the named slots and
retained accesses whose producer established that no slot was resolved. Those
accesses keep their source locations and unknowns; a missing retained relation
does not prove that an access is slotless. New access nodes record
`property_slot_resolution` independently of whether capacity permitted retaining
the resolved slot node or its relations.

For an unresolved read, set the property seed's `name` to the last
element of `properties.property_path`. For example, use
`{"kind":"property","name":"ACCELERATION"}` for `this.config.ACCELERATION`.
The name `config.ACCELERATION` selects a literal key such as
`this["config.ACCELERATION"]` instead. If several reads end in the same
key, check the full path and source range of each seed node before
attributing a read to a particular receiver.

Direct reads and writes of statically named `this` properties can share a
slot in class constructors and instance methods, or in functions with methods
installed on their prototype, including assignments of a local function. The
slot's `instance_receiver_id` identifies a constructor within one source file.
Its `object_binding_id` is null. Resolved relations identify the property on
that abstract receiver.
Runtime instance identity, property presence, mutation order, and values
remain unproven. Visible method extraction, including prototype destructuring,
callback use, and rebinding can make relations candidate and add `object-flow`
unknowns. Reading a getter or invoking a setter on a prototype can also make
its `this` relations candidate. A method installed on multiple prototypes can
retain a candidate slot for each known constructor.
Subclassing, replacement returns, and multiple or potentially repeating local
`new` sites can also introduce uncertainty. Statically identifiable constructor
and instance member aliases contribute possible targets when checking these uses.
Property traces traverse resolved relations. Dynamic keys, nested receiver
paths, and unsupported `this` scopes retain an access-specific unknown.

## Version comparison

REA pairs entities only when a tier produces one unique candidate on each side.
The tiers are exact content digest, exact module-source digest, exact node
identity, source-map identity, structural fingerprint, and a semantic key for
non-module entities. Lower tiers never override a higher unique match.

Module ordinals, stable minified names, and fuzzy text similarity are not
persistent identities. Duplicate candidates remain ambiguous. Source-map and
structural matches are high/medium-confidence inferences rather than exact
facts. Each item is `unchanged`, `added`, `removed`, `changed`, or `unknown`,
and the result includes its basis, candidates, changed dimensions, Evidence
links, limitations, and a `changed_from` graph containing all compared nodes,
their observations, and relationships.

Check source selection before interpreting an exact digest match.
Suppose `main.js` imports `lib.js`. Analyze the same directory once
without a filter and once with `--source-path main.js`. In either
comparison direction, the `javascript-asset` item for `lib.js` can have
`match.basis: "exact-content-digest"` with `status: "unknown"` and
`coverage` in `dimensions`. Its `limitations` explain that source analysis
was incomplete. The digest establishes that the bytes match, but the
narrower analysis did not examine the library's relationships. Include
`lib.js` on both sides to compare those relationships.

A matched pair whose only differing dimension is `location` counts as
`unchanged` when both input graphs have complete coverage and its neighboring
relationship identities are resolved. This includes an
identical module shifted by an earlier bundle edit and a named IPC channel
observed at a new offset. The item still reports `dimensions: ["location"]`
and both node IDs; the graph retains both original observations and coordinates.
Content, property, and complete relationship differences still count as
`changed`. With incomplete coverage, relocation alone remains `unknown` and
retains the location and coverage dimensions. Matching confidence is unchanged:
an inferred pair is not promoted to exact identity by this classification.

Complete inventory does not resolve ambiguous or unmatched relationship targets.
A matched module with identical bytes can therefore remain `unknown` when a
neighbor, including its containing chunk, has no cross-version match. The item
retains its exact content match, coordinates, candidate inventory, and an explicit
relationship-identity limitation. `coverage` is added to its dimensions only for
incomplete inventory. Definite content, property, or complete topology differences
remain `changed` while retaining any separate relationship uncertainty.
An unknown item with no observed content, property, or relationship difference
does not emit a `changed_from` edge; its pairing and uncertainty remain in the item.

For an `endpoint` item, read `match.status` separately from `status`.
Suppose both versions of `main.js` start with
`fetch(API_BASE, {method: "GET"})` and only a later declaration changes.
With `API_BASE` unresolved, the comparison can pair the call sites
(`match.status: "matched"`, `match.basis: "semantic-key"`) while reporting
`status: "unknown"` even with empty `dimensions`. The destination could
differ at runtime. Replacing the identifier with the literal `"API_BASE"`
instead leaves two unmatched endpoints with unknown status. Equal text
alone cannot establish that one target replaced the other.

Within a valid `file_occurrence`, `container_sha256` records provenance and does
not by itself count as a semantic property change. The graph retains the original
occurrence; its path and source digest still participate in comparison.
Unrecognized occurrence metadata remains part of property comparison.

An IPC handler with a literal channel pairs by side, operation, receiver kind and
channel, so an edit elsewhere in its file does not report it as removed and added.
The comparison covers the source of a function written inline in the registration,
not the functions it calls or the values it captures. When that source was not
recorded, as for `ipcMain.handle("save", save)`, a pair in an edited file is never
`unchanged`. The same holds for registrations on a window's `webContents.ipc`,
because the window is known only by its position in the source. Handlers with
dynamic channels do not pair by this key.

One-sided absence is `added` or `removed` only when the opposite input graph has
complete coverage. With partial, unavailable, or truncated input, the same
condition is `unknown`. The comparison retains every classified item and
ambiguity candidate. Coverage carries omitted counts and limits from each input
graph; comparison adds no caller-selected item, candidate, graph node, or edge
budget. Unresolved comparison items are recorded as a residual unknown linked
to the comparison Evidence in a live session.

## Historical source-to-bundle comparison

`compare_source_to_bundle` compares one cryptographically committed
`HistoricalSourceGraph` with authenticated application-graph Evidence. Use the
comparison to see how files from a historical source tree map to the current
application.

Run these commands with `jq` from a directory outside both inputs. Replace
`./historical` with the historical source directory and `./current` with the
current application path.

```bash
rea import-reference-source ./historical --detail full --json > reference.json &&
  rea analyze-javascript-application ./current --detail complete --json > application.json &&
  jq -n --slurpfile reference reference.json --slurpfile application application.json \
    '{reference: $reference[0], application: $application[0]}' > comparison-request.json &&
  rea compare-source-to-bundle comparison-request.json --json > comparison.json
```

The request takes the full historical graph under `reference` and the complete
application Evidence under `application`. In `comparison.json`,
`parameters.reference_root_sha256` and `parameters.application_evidence_id`
identify the inputs. Read `normalized_result.coverage` before interpreting
missing files.

The stable scoring model reports every admitted signal and weight: exact source
digest, source-map original path, exact current path, path suffix, Unicode-
equivalent path, basename, and language extension. Exact digest wins over
location inference; weak basename, extension, and Unicode-equivalence evidence
never forces a mapping. Unicode-equivalent spellings are candidate evidence
only because distinct filesystem paths can preserve those spellings as separate
files; multiple canonical-equivalent candidates remain unknown.

Source-map declarations and embedded source digests remain available when the
declared reference cannot produce a matching path. For example, a relative
reference that leaves the inventoried artifact or a pathname that decodes to a
NUL byte has an unresolved path. The raw declaration still identifies the
source-map observation.

Each historical source file is classified as `unchanged`, `modified`,
`removed`, `split`, `merged`, `duplicated`, or `unknown`. Multiple equally
scored path mappings form a static split inference. Multiple current file
occurrences with the exact historical digest are duplicated; multiple historical
paths with exact identity to one current occurrence are merged. Fresh file
observations carry their container digest, inventory path, and content digest.
Their asset, source-module, and export-binding representations form one candidate,
which retains `current_file_occurrence` and `representation_node_ids`. Equal bytes
at two inventory paths remain two occurrences even when they share an asset node.
Logical bundle modules and older observations without occurrence facts retain
their graph identities; matching does not infer common ownership from a label.
`removed` requires
complete historical and application inventories. The comparison analyzes and
returns all source files, candidate nodes, and matching signals represented in
the supplied graphs. Partial inventories remain unknown where absence cannot
be established. These static mappings do not claim runtime loading or semantic
equivalence.

## Export return-shape comparison

`compare_javascript_export_shapes` selects exactly one module path and export
name on each authenticated graph. Missing or duplicate exact selectors return
candidate inventory and an unknown result; the tool never chooses a fuzzy
match. An export is linked to a callable only through exact lexical/module
relationships recovered by the AST analysis. A later named CommonJS deletion
invalidates the earlier publication per exported field at the receiver owner;
surviving fields from the same assignment stay available. Descriptor-defined
fields retain unknown deletion success unless configurability is established.
Conditional or
dynamic deletions retain uncertainty. Unresolved invocation spreads remain
unknown source sequences and cannot publish a phantom array index.

Direct return expressions, including expression-bodied arrows, are evaluated
through an execution-free value lattice. Literal object fields and direct
return sites are represented in the result. Calls, dynamic spreads, computed
keys, and parser recovery remain partial or unknown. Known conditional and
logical tests select only the established branch; uncertain tests retain
alternatives. Object copies preserve known own primitive data fields at copy time while
unknown sources retain incomplete coverage. Array holes do not overwrite own
fields during a copy. Copied reference fields keep explicit uncertainty; shared
reference projection remains responsible for their later member reads.
Declaration initializers and later assignments share the binding-at-read owner;
a declaration-only `var` read before its initializer does not inherit the future
value. Earlier `break`/`continue` paths can leave a var initializer unexecuted.
Legacy non-strict block-function copies are indexed on their outer variable
owner, while strict/module and lexical-shadowing boundaries keep their values.
A catch-shadowed var declaration keeps declaration ownership separate from its
initializer's lexical assignment, including object and array destructuring slots.
Projected initializer facts retain their source and alias identity on the lexical
recipient, so a later mutation through that alias prevents reporting the original
object field as an unchanged constant. Ordinary functions own an implicit
arguments object; arrows retain lexical arguments lookup. Promise source identity uses
the same read-position selection and requires an unmodified intrinsic factory.

Rebound values are evaluated at their read position: saving an incoming parameter
before a later assignment preserves caller-dependent uncertainty, while a proven
preceding assignment can supply a constant. Unresolved ordering remains unknown.
Supported reads within object and array literals follow left-to-right evaluation;
an unproved relative order remains unknown. A later write in a separate conditional
block can still leave an earlier capture unknown because ordering across those
blocks is not proven.
Objects and arrays passed to calls, constructors, or tagged templates, used
as method receivers, or stored through property targets are not assumed
unchanged afterward. Property stores conservatively retain reference escape
uncertainty rather than pretending to execute later writes. References
handed back by local functions, methods, constructors, async functions, and
generators also retain escape uncertainty, including when the call is read-only;
this does not establish that a mutation occurred. Aliases
and shared children in spread and rest copies retain that uncertainty. Exposing
the copy alone does not invalidate copied primitive slots or unrelated containing
properties. Dynamic child writes such as `copy[key].value = 2` remain conservative
about which original slot was selected. Object rest
excludes consumed keys, array rest excludes the consumed prefix for known
arrays, and later explicit data properties and methods replace earlier object
spread references. A bounded dense inline array spread can supply exact slots
and keep the positions of later elements known. Accessors, sparse or unknown
spread sources, custom or uncertain iteration, and unknown computed keys keep
the affected reads uncertain.
Getter-local aliases of `this`, including direct destructuring and assignments,
retain their receiver when a returned shared reference is written. These writes
invalidate the earlier literal instead of claiming the getter executed or the
new value is known. Straight-line alias reads retain their capture order;
uncertain control flow remains conservative. A binding outside the getter or
`this` in a nested ordinary function is not attributed to the getter's receiver.
Private reads keep receiver projections separate from the private value's path.
Receiver projections follow known data fields initialized from `this` or earlier
self-referencing fields; static fields retain their declaring class identity.
An alias cycle that repeatedly selects deeper children retains escape uncertainty
at its recovered roots rather than claiming a fixed number of loop iterations.
Equivalent member reads in a repeating loop share unknown ordering instead of
creating a distinct capture for every branch history. Straight-line captures and
once-only loop inputs retain their own selection sites. When unobserved suffixes
are widened, their exact observed prefixes stay separate so unrelated siblings
remain known.

Writes through an object getter's returned receiver retain that uncertainty
when the object is an array element, nested inside mixed object/array
containers, or assigned to a previously declared identifier. Saving the getter
result in an alias does not make its old field values immutable. Known array
indices include holes. After a spread with unknown length, a later element
has only a minimum possible index. For these returned-reference writes, unrelated properties and known
array prefixes remain precise. Accessor applicability uses the shared object
reference owner for literal definition order, own-property shadowing, known
array elements and explicit literal prototypes. Getter invocation effects
project write and call operands through the same local alias and `this` owner
used by returned references. Reads of another selected getter continue that
effect walk. A receiver reached by these effects becomes uncertain on an
ordinary or optional read, compound assignment or update. A simple assignment
or deletion does not invoke the getter. Selected setters invalidate
the receiver and its shared children on assignment, including through known
array and prototype paths. Supported class descriptors use the same inherited
field and own-property shadowing rules as class reference selection. Inert
getters and ordinary data slots retain their supported precision. Exposing a
constructed receiver also exposes its retained shared field references, using
the same reference owner as selected getter effects.

Object spreads, rest copies and destructuring obtain their property reads from
the shared pattern-source owner. Copies read own enumerable properties;
ordinary destructuring can invoke an inherited getter. Operations requiring
primitive conversion conservatively expose their conversion operands, including
computed keys, arithmetic and untagged template interpolation. `using` and
`await using` expose the retained resource at its lexical scope exit; earlier
scalar reads retain their capture timing, including reads before a later scope's
disposal. Repeated loop iterations can expose
a previous disposal and therefore retain uncertainty. Private getter fields
retain their parsed initializer references; `super` reads use the selected
receiver conservatively, including superclass reads whose lookup and receiver
authority differ. Custom `instanceof` hooks expose their receiver and argument.
Known unmodified intrinsic Symbol keys cannot overwrite string properties or
invoke primitive conversion; their omitted symbol-slot inventory stays partial.
Shadowed or visibly replaced Symbol references retain unknown key effects.
These are source-derived effects,
not execution results or proofs of accessor purity. Reflectively installed
descriptors remain opaque; their setup calls retain ordinary argument/receiver
escape uncertainty. External prototype changes and unsupported runtime protocols
remain unknown rather than supplying exact post-invocation values.
Identifier references and closure captures share Babel syntax-role facts plus
explicit binding/write roles; noncomputed declaration keys and import/meta names
are not lexical reads. TypeScript type positions, including `typeof` type queries
and computed keys in erased signatures, do not evaluate JavaScript bindings or
create runtime calls or captures. Decorators on declared class fields can still
run when the class is defined, and a decorated declared or abstract field can
evaluate its computed key. Provenance-only expression-depth omissions enter
the same typed source coverage as value-evaluation bounds and remain visible in
retained application Evidence.
Immediate synchronous function results also share the loader reference owner.
An expression arrow returning the retained CommonJS `require` can preserve that
loader identity. Possible loader results with opaque alternatives or block
bodies retain candidate uncertainty; async and generator results are their
wrapper values.
This does not interpret `typeof` or Proxy behavior in bundler shims. Historical
source imports consume the same proven loader fact and keep their existing
requirement for a known loader association.

Direct generator and async calls produce iterators and
Promises; body returns do not become direct call-result flows. Their unresolved
consumption remains an explicit frontier. Replaced emitter bindings select their
initializer lifetime at each operation. A lexical `this` owner remains partial
because it does not prove one runtime instance.
Nested callable returns are not assigned to their parent callable. Projected
graph observations carry source ranges but never source text.

Return variants pair only when a literal discriminant such as `/type` has one
unique occurrence on each side and pairing is reciprocal. Source order never
implies correspondence. Each retained variant contributes a property inventory
of observed JSON Pointer names, including fields whose static values stay
unknown, plus that variant's parent-property coverage.

Changes use JSON Pointer paths with `added`, `removed`, `changed`, or `unknown`
status and a separate `presence` object (`present`, `absent`, or
`unknown-coverage`) on each side. A name is `added` or `removed` when one paired
shape proves presence and the other proves absence. Complete parent-property
coverage can establish absence even when field values stay unresolved. Proven
absence of an ancestor also establishes absence of its descendants. An observed
ancestor with unresolved contents keeps its descendants unknown. Identical literals are
omitted. Unresolved values that remain on both sides stay `unknown` when the
projections differ, and are omitted when presence is unchanged and the unknown
projections match. Incomplete spreads and other partial parent coverage keep
one-sided names `unknown` with `unknown-coverage` on the incomplete side.
Unpaired variants remain visible as unknown changes and still list their
property inventories, each with its own `source_range`. Inventories exclude
array holes and slots whose presence was invalidated by mutation; an unresolved
value alone does not make an observed property uncertain. `summary.added` and
`summary.removed` count
presence-level add/remove as well as literal value add/remove;
`summary.unknown` does not absorb complete-coverage presence-only gaps.
A partial comparison still records an unknown in the MCP session when matching
uncertain projections produce no changes and `summary.unknown` is zero.

The output includes exact selector candidates, omissions, Evidence links,
coverage, and limitations; it does not execute JavaScript. See
[runtime evidence](#runtime-evidence) when runtime semantics matter.

## CLI and verification

All six CLI commands accept inline JSON or a path to a JSON file. File inputs
must be regular files or symlinks to regular files. Directories, named pipes
and device files fail before JSON parsing.

`analyze_javascript_application` is an agent-budget operation. With `detail`
omitted, the CLI and an MCP session that retains Evidence and offers
`inspect_analysis_view` return complete Evidence inline when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget),
which defaults to 32,768 compact JSON bytes. Larger results can return a summary
when it fits. Other MCP sessions deliver complete Evidence within the transport
limit. Use `detail: "complete"` to request full inline delivery. On the CLI,
`--detail summary` requires `--evidence_output` to save the complete Evidence.

When building a `trace-javascript-semantics` request from a complete
`analyze-javascript-application --detail complete --json` reply, put the
whole reply in `application` alongside `query`. Passing only the reply's
`normalized_result` or its `semantic_graph` can cause
`evidence_integrity_mismatch` at `evidence_id` even if the source files
have not changed.

To verify the trace of a directory, compare its
`normalized_result.source_evidence_id` with the analysis record's
`evidence_id`. The trace has its own `evidence_id` but preserves the
verified directory's `subject.identity.sha256`. That digest identifies
the artifact, so it cannot distinguish two analyses of the same bytes.

The summary's `normalized_result.parent_evidence_id` identifies the complete
record. In the same MCP session, use that ID in a
`{"kind":"retained-evidence","evidence_id":…}` application reference. Follow
`delivery.next` to page the complete Evidence. When the summary itself exceeds
the budget or cannot be retained, MCP returns `resource_constraint` with the
paging call at `details.reported_limits.agent_budget.next`.

On the CLI, `delivery.next` identifies the saved bundle or cache file when
one exists. With `--no-retain`, a zero cache allowance, or a failed save, the CLI
may return `delivery.retained: "not-retained"` with no paging call. Use
`delivery.rerun.complete` to request full output or `delivery.rerun.retained` to
save the complete Evidence to a new bundle.

If an automatic CLI summary saved as `reply.json` includes an
`evidence-file` source in `delivery.next.arguments`, you can inspect
module references without rerunning the analysis. Passing the whole reply
to `inspect-analysis-view` returns `invalid_request`. Keep the source,
including its file path and Evidence ID, and replace just the view:

```bash
jq -e '.delivery.next.arguments
  | select(.source.kind == "evidence-file")
  | .view = {kind: "javascript", collection: "modules", projection: "references", limit: 8}' \
  reply.json > modules.json &&
  rea inspect-analysis-view modules.json --json
```

The result's `normalized_result.parent_evidence_id` should match
`summary.normalized_result.parent_evidence_id` in `reply.json`.

For a small working example, run these commands in an empty directory:

```bash
mkdir app
printf '%s\n' 'export const answer = 42' > app/main.js
rea analyze-javascript-application app --detail summary --evidence_output graph.json --json > response.json

node -p 'JSON.stringify({
  application: {
    kind: "retained-evidence",
    evidence_id: require("./response.json").summary.normalized_result.parent_evidence_id
  },
  seed: {kind: "module", value: "main.js"},
  direction: "both"
})' | rea trace-application-feature - --evidence-bundle graph.json --json
```

Check `normalized_result.source_evidence_id` against the parent ID and
`normalized_result.coverage` for seed matches and source coverage.
`summary.evidence_id` identifies the summary itself. Using it with this bundle
gives `details.reason: "missing"`. If you only have the bundle, use
[`inspect-evidence-bundle`](../../getting-started/cli.md#import-export-and-compare-evidence)
to find the `analyze_javascript_application` record. For your own tree, replace
`app` and choose a [seed](#feature-tracing) from that graph.

For MCP, use the complete record's `evidence_id` or a summary or inspection
view's `normalized_result.parent_evidence_id`. Substitute that ID for
`RETURNED_ID` in `{"kind":"retained-evidence","evidence_id":"RETURNED_ID"}`.
Pass the reference as `application`, or as `left` and `right` for comparisons.
Native-observation arrays and the nested static layers and runtime observations
in `reconcile_javascript_runtime` can mix references with inline records where
advertised. Both forms preserve identity, coverage and partial or unknown facts.

On the same MCP connection, `close_binary` preserves retained records.
A successful `reset_investigation` clears them. To reuse records on another
connection, export and import a bundle or supply complete inline Evidence.
Versions before 4.1.0 accept only full inline Evidence. Installing newer skill
instructions leaves that schema unchanged. See
[MCP Evidence inputs](../../reference/mcp-contracts.md#retained-application-evidence-inputs).

For two operator-provided directories or ASARs, run:

```bash
npm run verify:application-workflows -- \
  --left /absolute/path/to/version-a \
  --right /absolute/path/to/version-b
```

The verifier reconstructs both versions independently, compares them, runs one
literal trace when a seed is available, and compares the first common exact
export return shape when present. It prints only graph, artifact, and Evidence
identifiers plus matching, changes, summary, handoff, and coverage statistics;
it does not print source text. Use `--seed-kind` and `--seed-value` to select a
specific route, string, API, channel, module, native export, or node ID. Supply
all four `--left-module-path`, `--left-export-name`, `--right-module-path`, and
`--right-export-name` options to verify an explicit export pair.

Because source Evidence and derived Evidence are retained by the normal session
ledger, evidence bundles and analysis snapshots can carry these records without
another persistence format.

## Runtime evidence

Static graph workflows do not execute recovered code. When runtime semantics
matter, run behavioral probes directly against the relevant application
versions and capture them through the available browser, Electron, or process
workflows. Those observations do not prove behavior in an unobserved app
version or environment.
