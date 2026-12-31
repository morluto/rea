# Match native functions across builds

`match_native_functions` pairs two existing `list_procedures` Evidence inventories. Select `list_procedures` `detail: "summary"` to retain
complete source rows without transferring the entire inventory. Its
`parent_evidence_id` is the reference matching consumes.

Open the two targets in sequence on one MCP connection. Keep the first
inventory's parent ID when you call `close_binary`. It remains usable after
you open the second target. Matching uses the inventories without opening,
reading or executing either target or starting a provider.

To [reuse the records](reference/mcp-contracts.md#retained-application-evidence-inputs)
after a successful `reset_investigation` or on a new connection, save a bundle
containing both inventories beforehand and import it there.
Complete inline Evidence and CLI `source_bundle` inputs are portable alternatives.
For retained records, replace the placeholders below with the two parent IDs.

```json
{
  "left": { "kind": "retained-evidence", "evidence_id": "ev_<left digest>" },
  "right": { "kind": "retained-evidence", "evidence_id": "ev_<right digest>" }
}
```

Unique exact names with observed symbol origin are paired first. Inventory rows
or optional `list_names` Evidence identify dynamic/default names to exclude.
Unknown or conflicting origin does not establish name correspondence; complete
independent body bytes remain eligible. Exact names establish name correspondence,
not unchanged code or original-source identity. Ghidra publishes its symbol facts.
Its loaders name the entry point of an ELF, PE or Mach-O file `entry` and mark that
symbol `imported`. When the file's own symbol and export tables hold no such name,
the symbol also has `loader_role: "entry-point"` and does not pair functions.
Hopper, IDA and older imported dossiers retain unknown origin when no such facts
were observed. Display spelling alone, including `EntryPoint` or `FUN_` prefixes,
does not establish whether a name was generated.

Authentic Evidence selected for the wrong side, role, target, provider, profile
or document returns an input error naming the selected field or observation
index. Re-select compatible observations; authentication or contradictory producer
facts retain their separate integrity failures.

For unmatched candidates, optionally supply `left_observations` and
`right_observations`. `procedure_info` or existing `analyze_function` dossiers
give exact inclusive body ranges; `read_bytes` supplies memory bytes. An MCP
`analyze_function` summary reply is not a dossier: pass its
`parent_evidence_id` as a `retained-evidence` reference instead. Observations
must match the target identity, provider, analysis profile and document context
of the inventory on that side. Observations from a renamed or relocated copy
can still match when the file digest and target selection agree.
Adjacent, consistent overlapping and partially returned reads compose by their
observed extent; conflicting intervals remain gaps. A byte match requires every
body byte, equal total size, equal ordered range lengths, a unique SHA-256
fingerprint and the same known architecture. For ARM, different selected
instruction modes or architecture variants rule out a byte match. If only one
view selects a mode, identical bytes remain unresolved candidates. For example,
a Cortex-M Intel HEX program can match bytes in a raw image with the same
variant. An ELF inventory alone leaves the mode of each function unknown.

REA uses the observed body ranges and leaves relocation bytes unchanged. A
larger mapped read can serve several observed bodies. You only need to capture
the ranges you want to compare.

If a selected read returns `evidence_integrity_mismatch` with `details.reason`
set to `requested_address_unverified` or `address_space_unverified`, use
`details.side` and `details.evidence_id` to locate the observation. Compare
`details.requested_address` and `details.reported_address` before choosing a
replacement:

- `requested_address_unverified` means the request cannot be parsed as a
  coordinate. For example, a request for `30` does not establish that the
  caller meant the reported `0x30`.
- `address_space_unverified` can occur when the offsets agree but only one
  address names a space, as with `CODE:0x30` and `0x30`.

For these two reasons, verify the intended offset and address space, then
select a consistent read or omit it if you can compare without the bytes.
Two different offsets or two conflicting explicit spaces contradict the
request. REA marks that failure with `retry_class: "never"`.

For a matched function, its `evidence_links` include the selected byte reads
that covered its body. Request the `function-matches` view with
`collection: "byte-sources"` to page the selected `read_bytes` source IDs,
sides and limitations; intersect those IDs with the function's links. This
distinguishes, for example, Ghidra initialized-memory bytes from file bytes.
Identical overlapping reads retain the selected covering source, not every
corroborating read. Pages preserve the original source limitations and may end
early when the response budget is reached. If one source is too large for a
page, the error identifies its Evidence and the next offset; inspect the
original matching Evidence or export it if retained, then resume at that
offset. Older matching Evidence may not record this source selection.

This first slice reuses existing range observations. Stripped builds can require
many lightweight range queries when those facts are not retained yet. Matching
does not hide that acquisition cost or silently start those queries. Full
decompilation is unnecessary.

Repeated candidates stay `unresolved` groups without a Cartesian pair expansion.
`only_left`/`only_right` mean no exact counterpart in the supplied observations;
renaming, inlining, stripping, changed bytes or incomplete discovery can explain
them. They do not prove source addition/removal. `source_coverage` explicitly keeps
inventory completeness unknown and separately counts known byte fingerprints and
resolved correspondence. Provider limitations remain accessible.

`source_coverage.status` is scoped by `scope: "provider-observed-inputs"`.
`complete-within-inputs` means every supplied inventory row was paired: no
`only_left`, `only_right` or `unresolved` rows remain. It does not say the
inventories cover either binary; `left_inventory_completeness` and
`right_inventory_completeness` stay `unknown`, so a function missing from both
inventories is outside this result. `partial` means at least one supplied row
remains unpaired (`only_left`/`only_right`) or unresolved (repeated candidates
that cannot be paired uniquely).

Default `detail: "summary"` retains complete matching Evidence in MCP and returns
counts, both identities and coverage. Query its `parent_evidence_id`:

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "ev_<matching digest>"
  },
  "view": {
    "kind": "function-matches",
    "collection": "functions",
    "states": ["matched"],
    "sides": ["left"],
    "fields": ["name", "body_sha256"],
    "offset": 0,
    "limit": 20
  }
}
```

`collection: "matches"` returns relation identities, states, basis and member
counts. Large member lists are omitted by default; select `left`/`right` columns
explicitly or page individual `functions`. Batch `match_ids`/`function_ids`, exact function `names`, state
and side filters intersect. Mandatory identities and provenance survive column
selection. Default function rows include member limitations; an explicit `fields`
selection can omit them. `matches` and `functions` pages fit the
analysis-view page byte budget: a page may end before `limit` and continue via
`coverage.next_offset`, while a single row larger than the budget returns on its
own for transport delivery. Page coverage covers selected retained facts. Function identity binds
inventory Evidence and the owning inventory’s `source_index`, preserving same-address alternatives.
One validation, lazy member index and bounded recent filter are retained per
immutable parent; no live target state is cached.

When both functions already have unambiguous `analyze_function` dossiers in the
observations, a matched relation includes `compare_functions_input` with
directly usable retained references. Otherwise analyze just the selected canonical addresses in their
respective targets, then compare those dossiers. Matching never claims behavioral
equivalence. Optional informative CFG/call/string fingerprints from supplied
dossiers connect unresolved candidate groups only. They require observed CFG,
callees and strings, complete observed call coverage, no unresolved calls, and
the same analysis-profile identity. The CFG fingerprint retains the entry block
after address normalization; a function entry outside the observed block starts
cannot produce a structural candidate. Empty leaf-function buckets are excluded.
`structural_candidate_sha256` identifies that derived candidate signature; its
dossier link preserves the full supporting facts. Group membership does not
assert that every member pair is a candidate or equivalent.

CLI uses the same service and JSON input. `rea list-procedures` produces each
`list_procedures` inventory. `search --kind procedures` returns a pattern-filtered
`search_procedures` result, which matching refuses as an inventory.

```bash
rea list-procedures left.exe --provider ghidra \
  --detail summary --evidence_output left-bundle.json --json
rea list-procedures right.exe --provider ghidra \
  --detail summary --evidence_output right-bundle.json --json
# request.json: {"left": {"kind": "retained-evidence", "evidence_id": "<left parent_evidence_id>"},
#                "right": {"kind": "retained-evidence", "evidence_id": "<right parent_evidence_id>"}}
rea match-native-functions request.json \
  --source-bundle left-bundle.json --source-bundle right-bundle.json \
  --evidence_output matching-bundle.json --json > matching-reply.json
```

Each JSON reply's `summary.normalized_result.parent_evidence_id` names the complete
inventory in its bundle. The `list_procedures` inventory is an
[agent-budget operation](reference/limits-and-recovery.md#agent-result-budget):
with `detail` omitted, `list-procedures --json` prints the complete Evidence
when it fits the default 32,768-byte agent result budget. A larger inventory
prints a retained summary with `delivery` metadata instead of the complete
rows, so the default output is not always a matchable inventory.

For a budgeted CLI result with `delivery.next`, use `delivery.evidence_id`
as the `retained-evidence` reference and pass the bundle at
`delivery.next.arguments.source.path` with `--source-bundle`. Follow
`delivery.next` with `rea inspect-analysis-view` to page that record. If the
summary also exceeds the budget, the CLI keeps the delivery facts and omits the
summary. If the CLI could not save the bundle, rerun with
`--detail summary --evidence_output FILE` for a portable bundle or with
`--detail complete` to supply the complete Evidence inline as `left` or
`right`.

MCP applies the same budget when `detail` is omitted and the session can retain
and page the result. Use `delivery.evidence_id` as a retained reference in that
session, or request `detail: "complete"` for the full rows. When MCP withholds
an over-budget summary, the complete inventory stays in the session and the
error includes its paging request.

`source_bundle` resolves exact references from authenticated local bundles.
Default summary requires `evidence_output`, retaining full matching Evidence and
its selected source closure, including transitive Evidence links across supplied
bundles. Missing dependencies fail with an integrity error; unrelated records
are omitted. Publication never overwrites. Set `detail: "complete"`
in the JSON for all groups inline. Input bundles are unchanged.

Import the bundle into MCP for views or read the matching record directly
from the bundle on the CLI. The bundle also contains the source inventories,
so select the matching record using the summary's parent ID. The summary's
own Evidence ID identifies a different record.

```sh
jq '{source: {kind: "evidence-file", path: .evidence_bundle.path,
              evidence_id: .summary.normalized_result.parent_evidence_id},
     view: {kind: "function-matches", collection: "functions",
            states: ["matched"], sides: ["left"], fields: ["name"]}}' matching-reply.json |
  rea inspect-analysis-view - --json
```

Representation admission is bounded before cloning selected observations
and expanding matching indexes and repeated per-function source links. Each
inventory row is charged before parsing for the member it becomes, including the
report and Evidence copies that member is serialized into, so an oversized side
is refused before its rows are parsed. Inline Evidence and bundle records are
charged for the copies their authentication or loading creates. An exact
session reference to retained Evidence is borrowed without a copy, so only
what matching derives from it is charged; the inventory's own Evidence ID is
charged once, not per function. Selected observations are charged in full.
Measured under the 96 MiB default with Ghidra-shaped rows, about 20-character
names and no observations, about 22,000 rows per side fit through retained
`list_procedures` references, and about 10,000 through inline Evidence or CLI
`source_bundle` inputs. Work yields to
cancellation. No worker/provider concurrency is introduced; this budget is not
a bound on total process RSS.

The allowance defaults to 96 MiB and is the runtime setting
`native.matching_representation_bytes`, from 1 byte to 1 GiB. On MCP, call
`update_analysis_settings` with that setting and retry; it applies to the next
operation without restarting REA. For CLI or future REA processes, set
`REA_NATIVE_MATCHING_REPRESENTATION_BYTES` in the launch environment; `rea
setup` copies it into client registrations. An invalid launch value is refused
by matching only, and a runtime value repairs it. A refusal carries
`details.limit` with the effective value, its source and bounds. Raising the
allowance lets matching retain more in the REA process. The 1 GiB maximum is
an REA policy, not a host-capacity claim, and peak heap during a request can
exceed the allowance.

Summary delivery happens after complete matching Evidence is constructed and
retained. It reduces the initial reply, but does not avoid that construction or
raise the allowance. Repeated provenance remains
part of the complete member contract; splitting inventories into separate matches
would change global name/body uniqueness and is not an equivalent workaround.

The self-owned source fixture is [nativeFunctionMatching.c](https://github.com/morluto/rea/blob/main/tests/fixtures/nativeFunctionMatching.c).
On Linux x86-64, compile with `cc -O2 -g0 -fno-pie -no-pie -DVERSION=1` and
`-DVERSION=2`; copy the second binary and run `strip --strip-all` on that copy.
It includes unchanged/changed code, a byte-identical rename, a removed/added
observation, an inlined function, identical-code aliases and a renamed changed
function with an observed call/string signature. Analyze without executing the
fixture. Full-provider verification still needs caller-supplied Ghidra and Java.

Malformed inline Evidence is rejected after admission with its selected input field and observation index. A structurally valid record whose authenticated contents or digest disagree remains an integrity failure; changing input diagnostics does not make that record trustworthy.
