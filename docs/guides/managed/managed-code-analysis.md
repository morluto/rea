# Managed-code analysis

REA inspects .NET PE/CLI artifacts without loading or executing their code.
It can identify an assembly, inspect metadata and CIL, compare members across
builds, and connect declared native calls to supplied native-analysis evidence.
CIL is Common Intermediate Language, the instruction format used by managed
assemblies.

The canonical tool inventory is the
[build-generated catalog](../../reference/mcp-contracts.md#generated-catalog).

| Task                                                                        | MCP tool                            |
| --------------------------------------------------------------------------- | ----------------------------------- |
| Identify an artifact and its managed deployment form                        | `inspect_managed_artifact`          |
| Inspect types, signatures, method bodies, calls, and field access           | `inspect_managed_members`           |
| List declared native calls and native implementation indicators             | `inspect_managed_native_boundaries` |
| Inventory enums, enum arguments, and GUID literals                          | `inventory_managed_features`        |
| Recover embedded Protobuf descriptors                                       | `recover_protobuf_descriptors`      |
| Compare members across builds and map build-local tokens                    | `compare_managed_members`           |
| Check native call declarations against supplied export or function evidence | `verify_managed_native_boundaries`  |
| Import decompiled code against verified static member identities            | `import_managed_reconstruction`     |
| Add managed findings to an application graph                                | `project_managed_application_graph` |

Each has a matching CLI command: replace underscores with hyphens and prefix
the name with `rea`, for example `rea inspect-managed-artifact`.
Native-body bridge mapping and managed runtime execution are outside the
current tool set.

## Inspect an assembly

```bash
rea inspect-managed-artifact /absolute/path/Assembly.dll --json
rea inspect-managed-members /absolute/path/Assembly.dll --json
```

Use the artifact result to identify the assembly and its metadata coverage.
Member results retain build-local tokens, signatures, CIL bodies, and decoded
relationships. Use an exact reported `full_name` with `--type` when a focused
inspection is needed; see [selected member inspection](#selected-member-inspection).
Compare separate builds with [member comparison](#member-comparison), preserving
their paths, digests, and selection scope.

If the PE's `SizeOfHeaders` fails to cover its section table or exceeds the
file size, the artifact inspection retains PE identity and reports partial
coverage with the offset of that field. Managed metadata and CIL remain
unavailable because the section table cannot establish their file mappings.

### Field constant defaults

`inspect_managed_members` reads field-owned values from the ECMA-335 `Constant`
table without loading the assembly. Each selected field's `constant` contains
the declaration's row offset, element-type code, blob index and exact `raw_hex`,
plus its decoded `element_type` and `value`. For example, an `i4` declaration
with bytes `865d0000` returns `23942`.

Boolean, character, signed/unsigned integers, floating-point, UTF-16 strings
and class-null declarations are supported. `i8` and `u8` values are decimal
strings to avoid JSON integer precision loss. Floating-point negative zero,
NaN and infinities are the strings `-0`, `NaN`, `Infinity` or `-Infinity`;
`raw_hex` preserves their original bits. UTF-16 code units, including embedded
NULs and unpaired surrogates, are preserved.

`constant: null` means neither a Constant declaration nor `HasDefault` was
observed. Missing or duplicate declarations,
inconsistent flags, malformed values and unsupported element types return
`state: "unavailable"`, a limitation and partial coverage while retaining other
member facts. This decoding shares the existing metadata representation budget
and only decodes blobs for the selected fields.

Retained `managed-members` field pages can select `fields: ["constant"]` while
keeping original field identity and source offsets. These values are metadata
declarations, including enum members' encoded underlying constants, not observed
runtime state or inferred enum-name mappings. Parameter/property defaults are
not exposed by this field-focused reader. Member comparison still covers field
names, flags, signatures and declared layout; it does not compare constant defaults.

The encoding follows [ECMA-335, Partition II, sections 22.9 and 23.1.16](https://ecma-international.org/publications-and-standards/standards/ecma-335/).

### Declared type and field layout

`inspect_managed_members` returns `layout_declarations.classes` for `ClassLayout`
rows and `layout_declarations.fields` for `FieldLayout` rows. These follow the
declaring-type selection independently of MethodDef paging. Each row retains its
metadata token, physical row offset, raw owner index and any resolved owner token
or name. Field references use physical Field RIDs, including when FieldPtr
reorders a type's field list.

`packing_size`, `class_size` and `offset_bytes` are declarations from the file.
Zero packing selects the runtime platform default; zero class size means no size
was specified. The reader does not compute runtime sizes, inherited offsets,
alignment, object headers or native ABI compatibility. Explicitly overlapping
fields remain observable declarations. The encoding follows
[ECMA-335, Partition II, sections 22.8 and 22.16](https://ecma-international.org/publications-and-standards/standards/ecma-335/).

The layout inventory has its own `state` and `issues`. Duplicate, invalid-owner
or contradictory flag declarations are retained with partial coverage. Missing
or null inventory in an earlier or capacity-limited result means unexamined,
while complete empty arrays establish no corresponding table declarations.
The layout reader spends the shared metadata representation allowance after
members and user strings, so a layout capacity failure preserves those facts.

Use retained `managed-members` collections `class_layouts` and `field_layouts`
to page the same declarations after the source is no longer available. Class
layout `names` selects exact TypeDef names; field layout `names` selects field
names and `declaring_types` selects their declaring type. Projection always
retains the source row and owner coordinates. The summary reports both counts
and the independent layout coverage.

Member comparison includes a `layout` snapshot beside each matched field's
identity. Changes to layout kind, declared packing, size or explicit offset
make an otherwise identical field `changed`. An absent ClassLayout row and a
zero/default ClassLayout declaration compare alike. Static fields do not inherit
the instance layout. Missing explicit offsets, partial declarations or historical
results that did not inspect layouts leave that dimension `unknown`; an identical
authenticated artifact and field token can still prove source identity. This
field comparison does not compare empty types or establish runtime compatibility.

### Metadata overview and retained rows

The CLI and MCP return complete metadata inventories when `detail` is omitted
and the result fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget),
and can return a summary for larger inventories. In a retaining MCP session
with `inspect_analysis_view`, if the summary and delivery facts exceed the
budget together or the summary cannot be retained, use the
`resource_constraint` error's `details.reported_limits.agent_budget.next`
to page the complete record. Explicit `detail: "complete"` bypasses the agent
budget. The MCP transport limit still applies.

For identity and classification questions, select
`inspect_managed_artifact` with
`{"path":"/absolute/path/Assembly.dll","detail":"summary"}` on the first call.
This keeps the complete source in the session and returns a distinct linked
`inspect_analysis_view` overview with complete PE/CLI, classification and its
evidence, metadata status, module/MVID, assembly, frameworks, returned-row counts,
coverage/issues and limitations. No assembly is loaded or executed.

ECMA-335 permits empty metadata streams to be omitted. An absent `#Blob`
stream therefore does not prevent module or assembly identity from being read
when all blob indexes are zero; a nonzero reference to that missing heap is
reported as a missing-stream issue. Repeated `#Blob` declarations for the same
file range keep the blob facts and disclose the duplicate. Distinct ranges
leave nonzero blob indices unresolved. The result keeps module identity, row
counts, and other independent observations. A row whose current result requires
a decoded blob is omitted with partial coverage. A separate blob-backed fact
such as a method's local-variable signature remains unknown when other facts
about that method are available. An out-of-root stream declaration is malformed.

Repeated `#Strings` declarations for the same range keep the existing name
facts and disclose the duplicate. Distinct ranges leave nonzero string
indices unresolved. When there is exactly one Module row, its token, file
offset, generation, raw name index, and independently readable GUIDs remain
in `metadata.unresolved_module_name` if a malformed or ambiguous name lookup
prevents reading its name. The usual `module` object is null in this case.
Index zero still reads as an empty string when the Module row is unique.
If there are competing string heaps and multiple Module rows, Module
identity remains unknown even when a name index is zero. A known MVID can bound
build-local token identity even when the Module name is unresolved. Unreadable
names do not supply nominal member or type lookup keys. A nil or empty
TypeDef, MethodDef, or Field name leaves member inventory and cross-build
comparison coverage partial when the unreadable name could affect a match. A nil
TypeDef namespace is valid and leaves the type name unqualified.

Member inspection records readable row coordinates for unresolved names in
`unresolved_definitions`. It reports the TypeDef or MethodDef token, file offset,
and each failed Name or Namespace column with its original heap index. Method
rows also retain the raw RVA and any known declaring TypeDef token. TypeDef
coordinates cover the assembly-wide name scan. MethodDef coordinates cover the
source method interval and any exact declaring-type selection. Use
`inspect_analysis_view` with `kind: "managed-members"` and
`collection: "unresolved_definitions"` to page retained coordinates. A missing
collection in earlier Evidence means the inspection did not record it. When
capacity recovery keeps only the type inventory, `method_names_examined` is false.

If the metadata root declares both compressed (`#~`) and uncompressed (`#-`)
tables, REA reports both declarations and leaves the row layout unresolved.
The metadata version and PE/CLI evidence remain available. Member inventories,
module identity, and native imports that depend on the table layout are
unavailable. This applies even when the two declarations point to the same
bytes, because the table kinds differ. A declaration outside the metadata
root is still malformed.

Use `normalized_result.parent_evidence_id` to page original rows:

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "<parent_evidence_id>"
  },
  "view": {
    "kind": "managed",
    "collection": "attributes",
    "offset": 0,
    "limit": 16
  }
}
```

Collections are `references`, `resources` and `attributes`; rows retain their
original values, nulls, order, metadata tokens and offsets. Pages retain source
metadata status and coverage. Exhaustion covers the returned parent collection,
not all possible metadata, and empty rows under partial/unavailable metadata do
not establish absence. Tokens are build-local and require the recorded artifact
SHA-256 and known module MVID for cross-observation matching.

Retained views do not repeat the parser or require the source file to remain
available. Portable views use the authenticated original Evidence inline,
including the existing `inspect-analysis-view` CLI. Session record lifetime and
export/import semantics remain unchanged. A server without Evidence retention
rejects selected summary before analysis; complete delivery remains available.

### Member summary and retained member rows

In MCP, check that both `inspect_managed_members` and `inspect_analysis_view`
are available. If you start REA with the `dotnet` pack, add the application
family for retained views by using
`rea mcp --tool-families managed,session,application` instead.

`type_names` narrows the member inventory. It keeps MemberRef rows used by
selected method bodies and exported types with a selected full name.
Unresolved TypeDef coordinates still cover the assembly-wide name scan. Complete delivery of a whole assembly can still be megabytes, so an
omitted `detail` uses the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget)
described above. In MCP, select
`{"path":"/absolute/path/Assembly.dll","type_names":["Namespace.Type"],"detail":"summary"}`
to keep the complete source in the session and receive identity, metadata
status, the selection with its unmatched names, coverage/issues, the separate
user-string coverage, limitations and per-collection counts. Then page original
rows with view kind `managed-members`:

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "<parent_evidence_id>"
  },
  "view": {
    "kind": "managed-members",
    "collection": "call_edges",
    "offset": 0,
    "limit": 64
  }
}
```

Collections are `types`, `exported_types`, `fields`, `methods`, `member_refs`,
`call_edges`, `field_accesses`, `user_strings` and `unresolved_definitions`.
Use only `offset` and `limit` to page `unresolved_definitions`. Each page names
its collection, retains original rows, order, tokens, signatures and body facts,
and carries the source selection and coverage; `user_strings` pages carry the
literal pool's own coverage. Evidence whose member decoding exceeded capacity
never examined exported types or user strings; it reports a null count and
refuses those pages rather than returning an empty one.

For counts, choose a derived collection. To count types by namespace, use the same
retained source with this `view`:

```json
{
  "kind": "managed-members",
  "collection": "namespace_counts",
  "offset": 0,
  "limit": 20
}
```

Each row gives the recorded `namespace` and its `type_count`, largest first.
Ties keep the order in which namespaces first appear. Names are case-sensitive.
An empty namespace stays `""`, including on nested types with no namespace
of their own. The view does not infer a namespace from an enclosing type.

`page.source_count` counts the returned TypeDef rows. `coverage.total` counts
distinct namespaces among those rows. Check `selection` and `source_coverage`
before interpreting the counts. Exported types and unresolved definitions
are separate collections. To change the type selection, repeat
`inspect_managed_members` with the desired `type_names`.

With the same source, change `collection` to answer two more questions.
Use `offset` and `limit` to page all three count views.

- **Which types have the most returned members?** Use `type_member_counts`.
  Each type keeps its token, row offset and full name. `member_count` adds
  `field_count` and `method_count`. Only returned fields and methods with
  a declaring token that identifies one returned type contribute. Check
  `unassigned_fields` and `unassigned_methods` for excluded rows. Ties
  keep type row order. A zero count can reflect a partial inspection.
- **How long are the loaded strings?** Use `user_string_lengths`. Each row
  gives `utf16_code_units` and `literal_count`, shortest first. The view counts
  recorded `#US` literals, so two instructions loading one token count once.
  `page.source_count` and `source_coverage` refer to the literal pool.
  `coverage.total` counts distinct lengths. If the parent did not examine
  strings, the view is unavailable.

To find specific retained members without returning their IL anchors, select
exact names and defining types, then project columns:

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "<parent_evidence_id>"
  },
  "view": {
    "kind": "managed-members",
    "collection": "methods",
    "names": ["ParseNumber", "ParseReadNumber"],
    "declaring_types": ["Newtonsoft.Json.JsonTextReader"],
    "fields": ["name", "declaring_type", "signature"],
    "offset": 0,
    "limit": 64
  }
}
```

To search the saved report for types with `Json` in their name in one namespace,
use this view with the same retained source.

```json
{
  "kind": "managed-members",
  "collection": "types",
  "namespaces": ["Newtonsoft.Json"],
  "name_contains": "Json",
  "fields": ["full_name"],
  "limit": 20
}
```

`namespaces` selects exact recorded namespace values on `types` and
`exported_types`. Use `[""]` for an empty namespace. A nested type keeps its
recorded namespace even when its enclosing type has another one.

`names` selects exact values and `name_contains` matches one nonempty literal
substring. Both test `name` in types, exported types, fields, methods and member
references, `target_name` in call edges and `field_name` in field accesses.
All filters are case-sensitive and intersect before paging. Values in a list
are alternatives. An empty list matches nothing. Declaring-type filters select
`declaring_type` in fields/methods, `parent_name` in member references,
`target_declaring_type` in call edges and `field_declaring_type` in field accesses.
Types, exported types and user strings do not accept a declaring-type filter;
user strings do not accept a name filter. No display strings are reparsed.

`fields` accepts only columns of that collection. Omitting it preserves full
rows, including method bodies. Selecting `body` explicitly returns the full
recorded body and anchors; selecting no columns (`[]`) returns identity fields.
Projected or filtered rows add their original `source_index`; tokens and source
byte offsets remain, with defining/parent tokens or IL-site endpoints where
applicable. The page retains module/MVID, artifact digest, parent Evidence,
producer selection and source coverage. Full facts remain in the parent.

Paging offsets and totals count known matches in original order. `source_count`
counts the producer-returned collection; `unresolved_filter_rows` counts rows
that could match but lack a requested name/type. Those candidates remain unknown
and are excluded from the matched total. Exhausting the known matches does not
prove absence among unresolved or unexamined source rows.

#### CLI summary and saved member rows

The CLI accepts the same `complete` and `summary` detail choices.
`--detail complete` returns complete Evidence. Omitted, it returns complete
Evidence within the agent result budget. For larger metadata or member
inventories, the CLI prints delivery facts and includes a summary only when
it fits. Follow `delivery.next` to page a saved inventory even when the
summary is absent. If no copy was retained, rerun with `--evidence_output`
and a new path. To request a summary explicitly, choose a
new Evidence bundle destination so its original complete parent remains
available after the command exits:

```bash
rea inspect-managed-members /absolute/path/Assembly.dll --type Namespace.Type \
  --detail summary --evidence_output /absolute/path/evidence/members.json --json
```

`--evidence_output` writes the complete original Evidence in REA's canonical
bundle format and prints `{"summary": …, "evidence_bundle": {"path", "bytes"}}`.
Its parent directory must exist, and it never replaces an existing path.
Relative paths resolve against the command's working directory. The option
also works with complete delivery when a saved bundle is useful. Summary
without a destination is rejected before analysis. For partial Evidence
and committed-file receipts after failure or cancellation, see
[Evidence publication and source recovery](../../reference/mcp-contracts.md#evidence-publication-and-source-recovery).

Copy `normalized_result.parent_evidence_id` from the summary into the
`source.evidence_id` field of the `managed-members` request above, then save that
small request as `members-page.json` and run:

```bash
rea inspect-analysis-view /absolute/path/evidence/members-page.json \
  --evidence-bundle /absolute/path/evidence/members.json --json
```

The view command authenticates the selected bundle and resolves that exact
parent ID. It does not reopen the assembly, so the original target may have
been moved or removed. Subsequent calls can select another collection or use
the returned `coverage.next_offset` to continue the same collection. An inline
source already includes its parent and cannot also select `--evidence-bundle`.

Summary changes delivery, while type selection still controls decoding and the
same inspection resource limits apply. Each separate CLI page reads and
authenticates the saved bundle; the full source is retained on disk.

## Shipped scope

The canonical parser admits PE/CLI bytes and their metadata/CIL without loading
an assembly. It reports observed implementation markers and unavailable facts;
it does not itself unpack .NET single-file hosts or infer a NativeAOT identity
from an ordinary native PE. It does not decode IL2CPP; use
[IL2CPP metadata](../../il2cpp-metadata.md) for the image, type and method names in a
Unity `global-metadata.dat`. Inputs without admitted CLI metadata do not
become managed assemblies through naming or routing guesses.
Inspect separately obtained components explicitly and preserve their identities.

For ordinary .NET single-file hosts, use the existing artifact tools to
[inventory and extract bundle members](../../dotnet-bundles.md), then inspect the
extracted assembly explicitly with the managed tools.

A valid implementation marker establishes a candidate native boundary, not
recovered native semantics or runtime behavior.

An assembly targeting [.NET Standard](https://learn.microsoft.com/en-us/dotnet/standard/net-standard)
declares API compatibility across multiple .NET implementations. REA preserves
that target in `target_frameworks` and leaves `runtime_family` as `unknown`
unless independent markers identify a runtime family, such as a ReadyToRun
signature.
When ReadyToRun is observed, `runtime_family` remains `modern-dotnet` even if
Unity or target-framework hints are also present; the separate hint evidence
is retained in the classification evidence list.

### Resource admission

The static provider defaults to a 128 MiB eagerly retained PE snapshot and a
separate conservative 64 MiB budget for metadata, CIL decoding and projected
inspection records. The static inspection tools and Protobuf descriptor
recovery accept `max_snapshot_bytes` and `max_metadata_representation_bytes`
as positive safe integers in bytes. Their CLI commands and path comparison
expose `--max-snapshot-bytes` and `--max-metadata-representation-bytes`.
An omitted value keeps its default. Explicit values apply to that call without
a restart.

Snapshot refusal names its selected byte budget and tells the caller to raise
it for the same complete file. Representation exhaustion retains partial or
unavailable coverage and names the selected budget in its `resource-limit`
issue; raise that budget on the next inspection, or select fewer `type_names`
for members. For example:

```bash
rea inspect-managed-members /absolute/path/Assembly.dll --max-snapshot-bytes 268435456 --max-metadata-representation-bytes 134217728
```

Reads remain bounded if a file grows after admission. A cached snapshot is
rechecked against the current call's snapshot allowance and on-disk digest.
Shared heap strings are cached, but repeated output occurrences still consume
the representation budget. These are per-call resource policies, not PE format
limits or a bound on total V8 heap use. Raising one does not raise the other,
transport limits or available host memory.

Path-based member comparison uses the same per-input snapshot policy and
inspects its two selected paths sequentially, retaining each inspection rather
than both full byte snapshots. The limit therefore remains a per-file resource
admission rule, not an aggregate comparison limit. Comparison Evidence keeps
the caller-selected paths as its parameters and artifact locations.
When either side's member inspection exceeds its representation budget, the
comparison limitations name that side and its `resource-limit` diagnostic; its
empty member collections do not establish added or removed members. Each side's
`resource_limits` preserves the reported diagnostic's code, scope, detail and
nullable offset. An empty array means no resource limit was reported. Always read
the comparison coverage alongside member counts. To compare
a smaller selection, pass the same repeatable `--type` full names that
`inspect-managed-members --type` accepts to `compare-managed-members`, which
applies them to both sides and records them as `type_names`; over MCP, compare
two `inspect_managed_members` Evidence records selected with the same
`type_names`. A single selected type can still exceed the budget.
The CLI command composes that same workflow: it inspects each path as
`inspect-managed-members` does, then compares the two records. The two-record
MCP workflow keeps full source Evidence available for `inspect_analysis_view`
field selection and paging; path-based CLI comparison records the selected
paths, inspection options and per-side diagnostics, and keeps the baseline's
member Evidence when the candidate fails.

Input overflow returns a resource constraint. Decode or projection overflow
reports `resource-limit` with unavailable or partial coverage; omitted facts do
not become empty observations. Ambiguous PE section mappings are rejected
rather than interpreted according to section order.

Minimal Edit-and-Continue metadata marked by `#JTD` is not a standalone
assembly inventory. The pinned [.NET 9 reader](https://github.com/dotnet/runtime/blob/v9.0.0/src/libraries/System.Reflection.Metadata/src/System/Reflection/Metadata/MetadataReader.cs)
uses different reference widths for this mode, and delta handles require the
baseline and prior generations. The released
[metadata serializer](https://github.com/dotnet/runtime/blob/v9.0.0/src/libraries/System.Reflection.Metadata/src/System/Reflection/Metadata/Ecma335/MetadataBuilder.cs)
emits this marker with `#-`; the
[PE writer](https://github.com/dotnet/runtime/blob/v9.0.0/src/libraries/System.Reflection.Metadata/src/System/Reflection/PortableExecutable/ManagedPEBuilder.cs)
can embed that metadata root. REA reports `unsupported-metadata` at the marker
header before interpreting table rows, preserving the selected path, artifact
digest, parsed metadata version and stream names, and admitted PE/CLI facts.
Metadata status is partial; member and native
declaration inventories are unavailable. Empty collections do not establish
absence, and a requested type name is not declared unmatched. Ordinary
standalone `#~` and `#-` metadata keep their existing interpretation. This does
not add raw `.dmeta` input, baseline attachment or delta reconstruction.
Regression coverage uses authored metadata in a generated PE shell; it does
not establish naturally emitted application PEs, CLR loadability or a real
Edit-and-Continue execution.

### Selected member inspection

Member inspection admits type names, tokens, list ranges/counts, nesting facts,
module identity and their output representation before decoding members. If
later decoding or projection reaches the 64 MiB representation budget, the
result retains this type inventory with `coverage.state: "partial"` and the
original `resource-limit` coordinate. It does not return partially admitted
member collections: empty fields, methods, references and edges are unexamined,
not proof of absence; exported types, user strings and signature-resolution
attestation remain null. Summary and retained pages keep this partial coverage.
The selected capacity applies to the metadata and member projection together. If metadata or the type inventory itself cannot
be admitted, the result remains unavailable.

Use the returned `types[].full_name` values to select declaring types before
their signatures and CIL bodies are decoded:

```bash
rea inspect-managed-members /absolute/path/Assembly.dll --type Example.Parser
```

MCP uses `inspect_managed_members` with
`{"path":"/absolute/path/Assembly.dll","type_names":["Example.Parser"]}`.
Repeat `--type` or supply multiple unique `type_names` for several types.
Names match the reported `full_name` exactly. Top-level names require that
namespace-qualified spelling. Nested declarations also accept their bare
`name`, including when their own namespace is nonempty; this can select several
types with that name. Selection uses the parsed TypeDef facts and comparison
uses the returned declaring types, rather than reconstructing scope from the
caller's spelling. Each type's `enclosing_type_token` records its enclosing
TypeDef. `nesting_read` distinguishes complete source rows (true) from
incomplete rows (false). A null enclosing token
alone does not establish that a type is top-level.
Each selected type also retains `name_sha256`, a framed digest of its namespace,
name and enclosing names. It uses the same bounded, cached owner as signature
type operands and remains available when selection omits the enclosing types.
It adds one fixed-size digest per returned type rather than repeated name paths.

The result preserves the requested names in `selection.type_names` and reports
unmatched names separately. If metadata names are unreadable, limitations retain
that uncertainty. With no selection, `selection` is null and whole-assembly
inspection keeps its existing resource policy. Selection restricts types,
fields, methods, member references, exported types, call edges, field accesses
and user strings. Output size is still not guaranteed to be small.

Check `selection.unmatched_type_names` even when `coverage.state` is
`complete`. For example, suppose an assembly defines the top-level enum
`Demo.Mode` with two constants and no other type named `Mode`.

```sh
rea inspect-managed-members feature.dll --type Mode --json
rea inspect-managed-members feature.dll --type Demo.Mode --json
```

The first call succeeds with `selection.unmatched_type_names: ["Mode"]`
and empty `types` and `fields` arrays. The second returns one type and
three fields, including the enum's underlying `value__` field. Both
calls report complete coverage. Before treating an empty result as a
type with no fields, check that the selector matched a declaration.

Coverage describes the selected members. Comparisons leave members outside the
opposite observation's selection unknown, and application graphs report their
selected scope as partial. Neither makes an absence claim about the whole
assembly. The comparison resolves a member's declaring TypeDef token in its own source, then
checks that nominal `name_sha256` against the opposite selected type set.
Pairing, absence and aggregate selected-scope agreement share these retained
facts, including enclosing names, rather than requested spellings or display
labels. Equivalent requests can cover the same types, while the same display
name can select different nested owners. Such disjoint selected owners cannot
establish a member pair or added/removed status even when both inventories are
complete. Missing nominal identities cannot establish selected membership.
Incomplete selected inventories or missing identities leave aggregate agreement
unknown, and the comparison's `coverage.status` is then `unknown`; known
observed member pairs remain available. A side whose member inspection is
`unavailable` also makes the comparison `unknown`, even beside a known gap on
the other side. `partial` is reserved for known gaps such as a different
selected scope or an unequal method-row page.
Complete empty selected inventories agree even if their unmatched request names
differ. Whole-assembly and selected
inventories remain distinct scopes, and each source retains its exact request.
The `method_rows` interval records the examined zero-based MethodDef offset, row
count and full table total before type selection. A complete observation can
cover only that interval. Comparison keeps omissions from a method page unknown:
build-local row positions cannot prove member absence across builds.
`method_rows: null` (the row scope was not examined) also cannot establish
method absence; observed pairs and field inventory comparisons remain available.

For MCP callers, request `detail: "summary"` and page the `types` collection
using the returned parent Evidence ID. Select one or more returned full names
in a subsequent `inspect_managed_members` request. Selection is a recovery path,
not a guarantee: a single large type can still exhaust the representation
budget. A successful command exit means the Evidence
was returned; inspect `coverage.state` and `coverage.issues` before treating any
collection as complete.

### User strings

`ldstr` anchors keep their build-local `0x70` tokens. `user_strings.literals`
lists each distinct token loaded by an inspected method body once, in token
order, with its `#US` file offset and decoded value. Values keep their stored
UTF-16 code units, including unpaired surrogates. Token `0x70000000` names the
heap's empty entry at offset 0 and reads as `""`; any other item there is
malformed. The terminal flag is checked against ECMA-335 II.24.2.4, and the
length prefix against the width II.23.2 assigns. A difference is reported with
its byte offset as a user-string issue while preserving the readable literal.
Toolchain conventions can differ; this conformance observation does not
establish runtime rejection. A missing `#US` stream is one stream-level issue;
a malformed item is reported against its token. Repeated `#US` declarations
with the same file range keep the literals and disclose the duplicate. Distinct
ranges leave the literals unresolved and preserve the `ldstr` token anchors.
A declaration outside the metadata root still makes the metadata malformed.
User strings carry their own coverage: any of these makes `user_strings.state` partial and lists the issue
in `user_strings.issues`, while the member `coverage` and `metadata.status` are
unaffected, and readable literals remain. The state is also partial when an
inspected method's CIL was not fully decoded (a malformed exception section
alone does not count) or a method that may belong to the inspected types was
not inspected (its row could not be read, or its type's name could not be read
under a `type_names` selection), because `ldstr` instructions there were not
observed. Normalized CIL digests do not include decoded values.
`compare_managed_members` does not decode or compare literals: an unchanged
method does not establish unchanged strings, and the comparison says so in its
limitations. `user_strings: null` means the literals were not examined
(member decoding exceeded capacity or CLI metadata was unavailable).

### Edge target declaring types

`member_refs[].parent_name`, `call_edges[].target_declaring_type`, and
`field_accesses[].field_declaring_type` name the type that declares each
target. Referenced spec signatures validate encoded type coordinates against
the metadata tables, including nested type arguments and custom modifiers.
TypeRef resolution scopes are checked transitively with cycle detection;
readable names survive malformed scopes as partial evidence.
TypeDef and TypeRef names use the namespace-qualified `full_name`
form, and nested types keep bare names. A generic-instantiation TypeSpec
parent names its generic type, such as ``System.Collections.Generic.List`1``.
Other well-formed TypeSpec forms and ModuleRef or MethodDef parents stay
`null`. A `method-spec` call edge reports the name and declaring type of the
generic method it instantiates. A field access is named only by a field or a
field-signature MemberRef. TypeSpec and MethodSpec blobs are decoded with the
member-signature grammar, and a MethodSpec must instantiate a generic method
with as many type arguments as it declares. Malformed or unsupported rows and
blobs, and arity mismatches, make coverage partial. A readable MethodSpec
method column that names a method, or a TypeRef whose resolution scope is
invalid, keeps its name.

## Analysis objective

Start by identifying the artifact with `inspect_managed_artifact`, then inspect
its types and CIL with `inspect_managed_members`. Use [member comparison](#member-comparison)
for another build, and [managed/native boundary rules](#managed-native-boundaries)
when matching declared native calls to supplied native Evidence. Static inspection
does not load or execute the assembly. Reconstructed structure and unresolved
native/runtime questions retain their own authority and coverage.

When the selected source changes during acquisition or no longer matches its
admitted digest, inspection and comparison report retryable `artifact_changed`;
any completed hash retains the observed digest and byte count. Retry against a
stable source. This differs from corrupted retained Evidence, which remains an
Evidence-integrity failure. Malformed selected PE/CLI bytes are a target refusal,
not an input error, in inspection and comparison: `unsupported_target` with
`details.format` `pe-cli`, `details.failure_kind` `malformed`, and
`details.path` naming the file whose bytes are at fault, so a comparison names
the malformed side by its own path. `details.field` and `details.offset` give
the reader's structure and byte offset when known. The arguments are not at
fault, so no input recovery is offered. A metadata layout or signature form
outside decoder coverage is `unsupported_target` with `details.failure_kind`
`unsupported`.
Inventory status follows the same split: when a reader stops on such a form
(`unsupported-metadata` or `unsupported-signature`), `metadata.status` is
`partial` and an artifact's `classification.status` stays `managed`; only a
broken rule makes them `malformed`. A failed right-side comparison retains the
completed left observation.

## Member comparison

Call edges and field accesses retain `il_offset` as their instruction site within
the caller's build-local method token and artifact identity. Their
`target_identity_sha256` combines the existing enclosing-type nominal digest,
member name and resolved decoded signature. Comparison joins edges to their
instruction sites rather than array positions and compares these identities;
display labels alone cannot establish equal targets. Same-named nested types
under different enclosing types and different overload signatures stay distinct.
This is nominal metadata identity, not assembly resolution or runtime binding.
Edges without a resolved identity, unresolved/cyclic type scopes,
TypeSpec owners and unresolved MethodSpec instantiations retain unknown target
equivalence. The exception is a target the left and right sides reach under the
same caller and target tokens of the same authenticated artifact, with both
producers reporting `target_row_resolved: true`: those parsed facts establish
the same metadata row without a nominal identity. Malformed or wrong-kind
references, undecoded signatures and unresolved TypeSpec operands stay
unknown. This fact describes metadata
resolution, not runtime binding. Valid
MethodSpecs combine the base member identity with the resolved instantiation
signature, preserving generic argument distinctions.

Names and semantic labels do not establish durable member identity. Comparison
preserves observed differences, structural inferences, and unknowns separately.

Check the unavailable side's coverage and input diagnostics before interpreting
an empty list of changes.

Cross-version matching first pairs members of the same declared type and name.
A current declared type uses its observed `name_sha256`, so same-named nested
types in different enclosing types stay distinct even in selected inventories.
Malformed, missing, contradictory, cyclic or over-deep enclosing identity remains unknown;
the comparison preserves display names without using them to repair that gap.
Matching then pairs
methods by exact CIL/signature identity, then by signature, then by
structural body shape; fields by signature. Exact CIL/signature identity
requires equal raw CIL digests and decoded fingerprints. Equal decoded
fingerprints alone cannot establish an exact match: they omit switch targets
and collapse distinct NaN encodings. Only then may a remap pair a
renamed or moved member across declared types or names: a method by exact
CIL/signature identity or structural body shape, a field by exact decoded
signature. A remap never takes a member whose own declared type and name remain
unpaired on the other side, so a member is never taken from its own changed
counterpart. A member whose declared identity is unresolved could belong to any type. It
never makes a declared-identity pair, and any remap group it joins stays
ambiguous. Unresolved same-named counterparts prevent definitive added/removed
claims, while observed names and tokens remain available in the result.
The exact-signature key uses names only as part of that
full tuple; names alone never select a pair. Duplicate tuples remain ambiguous
rather than being paired by token order. Every round compares signatures by
`resolved_sha256`: the raw signature with each TypeDef or TypeRef operand
replaced by a digest of that type's namespace and name, hashed as separate
values so `A` + `B.C` differs from `A.B` + `C`, after its enclosing types for a
nested type (`Outer/Inner`). The defining assembly is not part of the name:
a TypeDef and a TypeRef with the same namespace and name compare as the
same nominal name, and a TypeRef's ResolutionScope assembly is ignored, so a type
forwarded from one assembly to another still pairs. Two different types with
the same full name in different assemblies therefore have equal name digests.
Comparison reports this scope limitation inline; it does not establish CLR
type identity or runtime binding equivalence.
Nesting deeper than 64 levels is not named, and such a signature compares by
its raw digest. Comparison keys keep resolved and raw digests apart, so a raw
digest never pairs with an equal resolved one.
Raw signature bytes name types by metadata row, and rows are build-local, so
the same signature usually has different raw bytes in two builds. A signature
that names no types resolves to its raw digest. When an operand cannot be
resolved, such as a TypeSpec, or when REA could not parse the signature, the
raw digest stands in. Missing or unreadable TypeDef and TypeRef operands are
reported as coverage issues. Invalid NestedClass rows retain their failure
reasons and withhold TypeDef signature identities; type names and nesting are
parsed once by their shared owner. Each current inspection records
`signature_resolution: "type-names-v2"`, even when none of its operands can be
resolved. Version 2 also appends readable names to signature operands, for
example `class:7772 (AnalysisJob)`. Coded indexes remain build-local references;
names are display text and do not change raw or resolved signature digests.
Nested names use `Outer/Inner`. Generic instantiations keep their decoded
arguments, for example ``class:9 (System.Collections.Generic.List`1)<string>``;
custom modifiers are named too. Valid but unresolved TypeSpecs, invalid scopes,
unreadable type names, cycles and nesting beyond the cap keep their raw operand
spelling. Invalid or missing metadata coordinates retain the existing malformed
signature result and source issue; rendering does not bypass validation.
The attestation is `null` only when member decoding exceeded capacity, and then
no members were examined: an inspection with `null` resolution and any field,
method, member reference, call edge or field access is malformed. The signature
is exact whether or
not REA decoded it, so undecoded signatures pair by that tuple too, but they
never enter structural rounds. An unmatched member is therefore reported as
`unknown`, not added or removed, when its own signature was not decoded or when
the other side has an unpaired member, one-sided or ambiguous, with the same
declared type and name whose signature was not decoded. A decoded signature
that still compares by its raw digest is treated the same way: an unmatched member with one, or beside an
unpaired same-named member with one, is `unknown`, because its raw bytes name
types by build-local row. A matched unresolved signature also remains unknown
unless another observed dimension establishes a change; identical row bytes
can reference different TypeSpec contents. Its resolution limitation is retained
even when another dimension changes.

For a matched method, an unavailable or partial body makes body-shape facets
unknown while preserving observed signature differences. For complete bodies,
a difference in either the raw CIL digest or the decoded fingerprint is reported
in the `cil` dimension, including reordered switch targets with equal decoded
fingerprints. Structural identity compares resolved signatures, the limited
decoded-CIL tuple fingerprint,
constants, and bounded shape context. It reports all candidates at the winning
score and remains ambiguous when the evidence does not distinguish them. The
digest does not itself remap metadata tokens.

Matched methods also compare aligned references. `call-shape` and
`field-shape` report opcode and operand-kind differences. `call-target`
and `field-target` compare resolved member identities from `call_edges` and
`field_accesses`. Within the same artifact they can also match the same
metadata row. Across artifacts, tokens and display names alone cannot
establish target identity. Missing or unaligned edges leave it unknown. `exception-shape` compares clause flags and
ranges. `exception-target` compares the nested nominal catch-type name digest;
for resolved TypeDefs it also compares the enclosing assembly identity. A
different known name or assembly scope establishes a change. Equal TypeRef
names remain unknown because their resolution scope is not resolved here.
Exception tokens remain in the source facts but are not cross-build identity;
an unresolved catch type leaves that facet unknown. The method body retains the
display `class_type`, nested `class_type_name_sha256`, and whether its local
token identifies a TypeDef. A TypeDef digest alone does not prove identity
without matching assembly identity. Missing assembly identity and equal TypeRef
names leave the comparison unknown.

Tokens are always remapped through observed structure. A caller cannot carry
`0x06001234` into a new MVID and assume it names the same method.

## NativeAOT metadata recovery

NativeAOT removes the ordinary CIL method bodies, so a CIL decompiler cannot
reconstruct those bodies as C# source. The executable remains a native target
for Hopper or Ghidra, where decompilation produces pseudocode and analyst
inference. This is a different route from ordinary managed member inspection.

NativeAOT is not limited to Windows `.exe` files. The native image can be PE,
ELF, or Mach-O, and NativeAOT can also publish shared libraries (PE DLL, ELF
`.so`, or Mach-O `.dylib`) with explicitly exported entry points. Identify the
image from its bytes and loader metadata, not its filename extension. When the
image is inside an application bundle, inventory or extract the bundle first
and carry the component identity into native analysis. Matching PDB, ELF debug,
or dSYM sidecars can add symbol evidence when the selected provider supports
them; verify their identity and keep them separate from observations made from
the executable itself. [Microsoft's NativeAOT overview](https://learn.microsoft.com/en-us/dotnet/core/deploying/native-aot/)
lists supported OS/architecture targets and deployment limitations, while its
[native library guide](https://learn.microsoft.com/en-us/dotnet/core/deploying/native-aot/libraries)
describes exported shared-library entry points.

REA offers a built-in read-only snapshot parser for x64 PE/RTR 9.1 metadata and
an optional Linux headless Ghidra adapter for annotations and broader recovery.
The adapter requires a locally built `REA_GHIDRA_NATIVEAOT_JAR`; REA does not
install it or its toolchain. The [NativeAOT guide](../../providers/ghidra-nativeaot.md) defines
these routes, their layout/host restrictions, derived-memory provenance, and
verification coverage.

REA's experimental Windows Ghidra boundary admits native x86, x86-64, ARMNT (Thumb-2) and ARM64 PE
applications and DLLs for static analysis. For x64 PE NativeAOT, the read-only
parser also runs there; the [NativeAOT guide](../../providers/ghidra-nativeaot.md) lists what a
Windows host covers.

For NativeAOT analysis, preserve the selected native artifact's path and digest
and report recovered type data with its returned provenance. Linking those types
to native function addresses requires verified
provider evidence; names or vtable similarity alone do not prove that a native
function implements a specific managed method.

<div id="managednative-boundary-rules"></div>
<div id="managed-native-boundaries"></div>

## Managed/native boundary rules

`verify_managed_native_boundaries` compares declared P/Invoke module and entry
point identities with supplied native export or function evidence. Name/module
matches establish declaration links; they do not establish that a call executed.
When either side lacks a usable module identity, a matching name remains
unresolved and retains the candidate evidence; REA reports a module mismatch
only when both identities are available and their format-specific comparison
establishes a difference. ELF module names retain case, PE module names compare
case-insensitively, and a case-only match for Mach-O or an unknown format stays
unresolved because the available Evidence does not establish case behavior.
The authenticated subject format establishes the native platform: thin and
universal Mach-O use the same lookup rules; missing or unrecognized formats
remain unknown. Retained source Evidence keeps its original subject format.
For PE imports, `.dll`, `.exe`, a trailing period, and absolute paths suppress
appending `.dll`; other names may also be tried with `.dll`. Unix loaders use
the platform suffix (`.so` or `.dylib`) and `lib` prefix variations. A suffix
already present at the end of the name or before a period still gets an
appended-suffix variation, so Linux can match `nativedep.so.6` with
`libnativedep.so.6`. The `lib` prefix is omitted when the name contains `/`, and
absolute paths are used as supplied. POSIX paths keep backslashes as literal
characters. These candidates follow [Microsoft's native library loading rules](https://learn.microsoft.com/en-us/dotnet/standard/native-interop/native-library-loading).
These filename rules compare declared and observed identities; they do not
establish which library the runtime loaded.

Signatures retain their decoded fields, but a Field or MethodDef row whose
signature has the other member kind is malformed and cannot establish an
unchanged signature. Comparison retains exact byte-based pairs for malformed
signatures, including empty, truncated, or invalid headers, but reports them as
unknown with a `signature-malformed` limitation when no change is observed.
Each method and field comparison item states its limitations as
`{code, side?, message}` objects: `code` names the reason, `side` names the
other inventory when the reason concerns it (for example
`unknown-within-incomplete-metadata` with `side: "right"`), and `message`
explains it. Read the code rather than the message text.
Runtime-provided methods have the Runtime code type or the InternalCall
implementation flag, as core library FCalls do. They are counted separately in
`native_implementations.runtime_provided`; they have no file-backed native body
for this workflow to map and do not increase `native_body_unresolved`.

An empty declared import name remains unchanged in verification Evidence and
produces no native-name candidates. With a supplied PE native context and
`no_mangle: false`, an unspecified charset includes the ANSI `A` candidate;
`auto` includes the Windows Unicode `W` candidate. Other native formats do not
inherit these Windows defaults. Known ELF and Mach-O contexts use the declared
entry point without A/W suffixes or Windows stdcall decoration, including when
the metadata declares an explicit ANSI or Unicode marshalling charset. The
original charset and calling convention remain unchanged. This follows the
[.NET runtime's platform-specific entry-point lookup](https://github.com/dotnet/runtime/blob/v10.0.0/src/coreclr/vm/method.cpp#L3134-L3177).
Windows name decorations are static inferred candidates;
exact spelling still suppresses decoration and no runtime binding is proven.
The mapping follows [Microsoft's charset guidance](https://learn.microsoft.com/en-us/dotnet/standard/native-interop/charset).
Partial input coverage records a residual question even when no unresolved
individual boundary was produced. An unavailable boundary inspection read no
P/Invoke declarations, so the verification's `coverage.status` is `unknown`,
even beside non-exhaustive native exports. Selected literal inventories likewise remain
partial when unknown MethodDef ownership can hide a selected body.

Metadata tokens are not native addresses. Native body mapping for C++/CLI,
ReadyToRun, NativeAOT, and IL2CPP requires separately verified format and provider
support. The managed static tools do not recover those mappings. The optional
[Ghidra NativeAOT extension](../../providers/ghidra-nativeaot.md) has its own supported boundary.

Declared import inventory supports a bounded positive claim. Its absence does
not exclude dynamic resolution, generated code, protected code, native helpers,
or server-side behavior.

## Application graph relations

`project_managed_application_graph` turns member Evidence into `contains`
edges for declarations, `imports` edges for P/Invoke declarations, and two
relation kinds read from method bodies:

- `calls` links two `managed-method` nodes when a `call`, `callvirt`, `newobj`
  or `jmp` site in the caller targets a MethodDef in the inspected module.
- `accesses` links a `managed-method` node to a `managed-field` node for each
  field it loads, stores or takes the address of.

Each edge stands for every site between one source and one target. Its
properties carry `site_count` and per-opcode `opcodes` counts; `accesses`
edges also list `access` as `read`, `write` and/or `address`. Edge evidence
links the member Evidence.

Some sites are counted rather than projected: calls to MemberRefs (members of
other assemblies or of generic type instantiations), generic method
instantiations (`MethodSpec`), unknown targets, `ldftn`/`ldvirtftn` function
pointer loads, recursive self-calls (the graph has no self-loops), MemberRef
fields, and sites whose method or field node is absent, for example under a
type selection. Limitations name each counted class, and graph coverage is
`partial` with `omitted_count` equal to the omitted sites when nothing else is
incomplete. A missing `calls` edge is therefore not evidence that a method is
never called.

A supplied inspection whose parser coverage is `unavailable` examined nothing,
so the graph cannot tell what it omits: the result's `coverage.status` and the
graph coverage are then `unknown`, even beside a known gap in another source.
`partial` is reserved for known gaps.

## Evidence record shape

Member comparison, application graph projection, and managed/native verification
authenticate supplied inspection Evidence and check that any subject SHA-256
matches the normalized artifact SHA-256. A valid Evidence ID alone does not
establish that those two identities agree. Evidence without a subject remains
usable, with no subject digest available to cross-check.

Artifact inspection returns the selected path, byte length and SHA-256, observed
PE/CLI classification, assembly and module identities, and metadata coverage.
Member inspection binds build-local tokens, signatures, row offsets, method
bodies, and decoded relationships to that artifact and MVID. Missing or malformed
facts remain explicit in coverage and per-member status.

Metadata table streams may carry the CLR-compatible `ExtraData` extension
(`HeapSizes` flag `0x40`), which Microsoft readers honor although it is not
specified by ECMA-335. REA skips its fixed four-byte word after the row counts
before decoding table rows; the word's value is not a length. An incomplete
word is reported as a metadata coverage failure at its file offset, without
reading beyond the declared table stream.

For unoptimized `#-` metadata, nonempty `FieldPtr` and `MethodPtr` tables
translate TypeDef list positions to physical member definitions. REA resolves
these indirections for member ownership and local attribute-constructor types;
field and method tokens still identify the original definition rows.
`field_list` and `method_list` retain the metadata's list coordinates, which
refer to the pointer table when present rather than necessarily contiguous
definition rows. Invalid or nonmonotonic list coordinates and malformed or
ambiguous pointers leave affected owners unknown with partial coverage while
preserving readable member and attribute facts.
For each list column, ordering checks compare consecutive valid coordinates
even across invalid rows. A provable decrease leaves the affected ownership
unknown. Retained declaring-type filters count these candidates in
`unresolved_filter_rows`; omit that filter to retrieve their known-name rows.
The retained inverse indexes are admitted against the existing representation
budget before allocation.

Custom-attribute `type_name` uses `Outer+Nested` when its local TypeDef or
TypeRef enclosing chain is readable. A constructor on a generic-instantiation
TypeSpec, as a generic attribute such as `[Field<EnumValue>]` emits, names its
generic type, such as ``ObjCBindings.FieldAttribute`1``. It remains `null`
when the constructor's type or required enclosing facts cannot be resolved.

`exported_types` reports ExportedType rows as declared. Facade assemblies such
as .NET `System.Runtime.dll` provide their types this way: `forwarder: true`
marks a type forwarder, and `implementation_token` names the AssemblyRef, File,
or enclosing ExportedType row that implements it. REA does not load the
implementing assembly to resolve the forwarded definition, and
`compare_managed_members` does not compare exported types. `exported_types:
null` means the table was not examined. Member Evidence without this field is
malformed; recreate the observation with the current release.

CLI `#GUID` heap values retain their exact 16-byte GUID text. REA does not impose
RFC 4122 UUID version or variant bits on MVID, EncId, or EncBaseId because
ECMA-335 metadata does not require those bit patterns. Tokens and RVAs are
build-local coordinates, not durable cross-build identities or native addresses.
Field and method signatures validate embedded TypeDefOrRefOrSpec operands
against the artifact's metadata tables. An invalid operand leaves the member
name and raw signature digest available while marking that signature malformed
and coverage partial.
A fat method header's nonzero LocalVarSigTok must name an existing StandAloneSig
row whose blob is a structurally valid LocalVarSig. REA validates its local
types and exact blob coverage, retaining `local_var_signature` with the raw blob
digest and whether named types, modifiers, or generic variables require metadata
or declaring context; it is null when the method has no locals signature. An invalid
token or malformed signature leaves decoded CIL anchors intact but marks the
body malformed and coverage partial. Unsupported local type encodings retain
the readable body with partial coverage. Zero continues to mean no locals
signature. Raw table tokens are not cross-build identities. Comparison uses
validated context-free signature digests; signatures requiring metadata or
declaring context remain unknown across artifacts.

## Decoded-CIL fingerprint

`inspect_managed_members` exposes two method CIL hashes with different byte
boundaries:

| Field                  | Input                                                                                                     | Excluded from the digest                                                                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `il_sha256`            | The exact `il_size` raw CIL bytes after the tiny or fat method header                                     | Method header, locals signature blob, alignment, and extra sections including exception clauses                                                               |
| `normalized_il_sha256` | UTF-8 `JSON.stringify` output for the instruction-order array of `[opcode, operand_kind, operand]` tuples | Instruction offsets except projected scalar branch targets, switch targets, resolved metadata/string identities, method header, locals, and exception regions |

The normalized field is available only when the entire CIL stream decodes with
status `present`. A malformed or absent body reports `null`. The tuple format
is defined here.

Tuple operands use these exact projections:

- operand-free instructions: `none` and `null`;
- metadata and user-string operands: the build-local token as lowercase
  `0x`-prefixed eight-digit hexadecimal;
- scalar branches: the target CIL byte offset as a decimal string;
- `switch`: the case count as a decimal string, without target offsets;
- signed integer and variable operands: decimal strings; floating-point
  operands: JavaScript's `String` representation of the decoded IEEE value.

Complete `switch` instruction anchors also retain `switch_targets`, an ordered
array of CIL byte offsets, and `switch_fallthrough`, the offset immediately
after the complete table. Each signed table displacement is relative to that
fallthrough offset. Duplicate targets and case order are preserved; an empty
table is recorded as `[]`. Historical anchors may omit both fields. A malformed
or truncated table has no complete anchor, while earlier decoded anchors remain
available. The shared metadata representation limit admits the target array
before allocation and charges its retained output.

These fields report encoded branch destinations. They do not establish that
targets are instruction boundaries, are inside the method, or form valid runtime
control flow. Negative or out-of-body offsets remain observable. They do not
change the `member-result-v1` normalized fingerprint: its switch operand remains
the case count, and exact CIL comparison continues to use the raw IL digest.

For `ldtoken` MemberRef operands, `operand_kind` follows the parsed member
signature (`field` or `method`); if that signature does not establish the kind,
the anchor keeps the generic `token` classification.

Opcode names retain short/long forms and prefix opcodes. This makes the value a
reproducible decoded-tuple fingerprint, not a canonical semantic CIL identity:
it does not resolve tokens across MVIDs, does not commit full control flow or
exception semantics, and does not replace the raw CIL digest. Cross-build
comparison requires equal raw CIL digests as well for exact CIL/signature
matches and reports ambiguity when structural evidence is insufficient.

For example, a present body (including any valid declared locals signature)
whose IL is `nop; ret` serializes exactly as
`[["nop","none",null],["ret","none",null]]` and has digest
`5e5fad7741cb44bca3a4f045546b7449990da343f612f5f34c0ca30e9eee0636`.
This vector specifies the tuple order, `null` handling, absence of whitespace,
UTF-8 encoding, and lowercase hexadecimal output.

## Tool and packaging boundary

The production parser is REA-owned TypeScript and ships with the existing Node
application. Deterministic conformance uses source-owned byte-built PE/CLI
fixtures and expected semantic facts. An optional real ILSpy lane runs only when
its executable is explicitly supplied; the default lane does not establish
independent pinned-oracle parity. Production inspection needs none of those tools.

- `ICSharpCode.Decompiler`/`ilspycmd` can supply reconstruction inference.
  A BYO reconstruction import records the supplied version
  and remains non-canonical. When `REA_ILSPY_CMD_PATH` points to an absolute
  runnable `ilspycmd`, `verify:managed` runs a source-owned real ILSpy oracle
  and imports its C# output as reconstruction inference against exact static
  member Evidence.
- The package contains no .NET runtime, SDK, ILSpy installation, proprietary
  assembly, or compiled conformance fixture.
- Setup never installs or upgrades those tools. Doctor may inspect an explicit
  optional path without changing it.

Real-tool downloads used in development or CI require exact package coordinates
and SHA-256 lock entries. They are cached outside the source tree and restored
into isolated directories. Updating any coordinate requires review of license,
runtime, supported host, output contract, and conformance results.

Target platform is not host support. The canonical parser must inspect
Windows-produced PE/CLI bytes on REA's supported Linux and macOS hosts with the
same result. Pinned Windows oracle jobs may provide additional conformance, but
do not establish that the REA managed analysis workflow has been verified on a
Windows host. The [experimental Windows Ghidra boundary](../../providers/windows-ghidra-p0.md)
has its own host and provider verification scope. Native
ReadyToRun, C++/CLI, NativeAOT, or IL2CPP coverage is additionally constrained
by the selected Hopper/Ghidra host and format matrix.

## Conformance verification

The current lane uses source-owned byte-built fixtures and malformed-input
regressions, with optional operator-supplied applications and ILSpy verification.

Run the deterministic lane with `npm run verify:managed`. See
[testing](../../testing-lanes.md#real-toolchain-verification-lanes) for prerequisites and
coverage. Generated outputs belong outside tracked fixture directories and must
not remain after verification or packaging.

Verification compares semantic facts, not decompiler text. It checks resource
ceilings, deterministic ordering, complete cleanup, CLI/MCP parity, Evidence
commitments, packed-package behavior, and target-free MCP startup. A parser and
an oracle disagreeing on malformed input is investigated explicitly; one tool's
acceptance does not automatically make the bytes valid.

## Operator-local osu! benchmark

Run the optional benchmark with your own application and manifest.

```sh
REA_MANAGED_APP_MANIFEST_PATH=/absolute/managed-app-manifest.json npm run verify:managed
```

Give `target` a path and SHA-256. Relative paths resolve from the manifest.
Include at least one `methods` entry with the MethodDef `token`,
`signature_sha256`, `il_size`, and `normalized_il_sha256`. Use `il_sha256`
to check the exact CIL bytes as well. The
[manifest parser](https://github.com/morluto/rea/blob/main/scripts/verify/managed/manifest-parser.mjs)
defines the optional target identity and graph or feature-trace expectations.

The verifier checks supplied target identity before paging directly to the
selected methods. It reports assertions and compact identities for that build.
It keeps the manifest and application local and checks only selected static facts.

Set `REA_ILSPY_CMD_PATH` to an absolute `ilspycmd` path to also require the
ILSpy fixture oracle. It checks class listing and an imported C# result, and
reports digests and Evidence IDs. This optional benchmark supplements the
[source-owned conformance lane](#conformance-verification).

## Runtime behavior boundary

Managed inspection does not execute assemblies or observe CLR internals.
Questions about actual behavior remain unknown until supported runtime
evidence is collected. A direct process capture can retain declared inputs,
outputs, filesystem and protocol activity for a target run; it does not prove
which managed methods executed or how the CLR resolved them.

## Method metadata during build comparison

Managed member comparisons report a `metadata` dimension when an observed
MethodDef flags or implementation flags value differs, including accessibility
or synchronization changes. Observed method-body `init_locals` and `max_stack`
differences also contribute to `metadata`, even when CIL decoding is incomplete.
For complete bodies, presence or absence of a locals signature also contributes;
the locals table token is build-local and is not compared. Different validated
context-free LocalVarSig digests report a metadata encoding difference without
asserting a semantic type change. Equal digests establish unchanged bytes only
when neither signature requires metadata or declaring context. Absent and
context-dependent signatures keep local identity unknown, preserving any independently observed changes. The same method token
in an artifact with the same authenticated SHA-256 identifies the same local
signature bytes.
An unavailable header value keeps body coverage unknown rather than establishing
equality or a difference. These comparisons are separate from the CIL/signature
matching tiers: identical instructions do not establish unchanged method metadata.
The reported difference is static metadata evidence, not proof of runtime behavior.
