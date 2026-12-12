# Match native functions across builds

`match_native_functions` pairs two existing `list_procedures` Evidence inventories. Select `list_procedures` `detail: "summary"` to retain
complete source rows without transferring the entire inventory. Its
`parent_evidence_id` is the reference matching consumes.
Targets may be opened sequentially; matching never opens a target, rereads its
file, executes it or starts a provider. Preserve each inventory before closing its
target, or import its Evidence bundle later. `close_binary` clears session
records. Export each bundle before closing; after collecting both sides and
closing the last target, import both bundles, then use their references. Keeping
only an Evidence ID across close is insufficient. Complete inline Evidence and
CLI `source_bundle` inputs are portable alternatives. Pass Evidence or exact
session references as `left` and `right`:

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
not unchanged code or original-source identity. Ghidra publishes its symbol facts;
Kuna, Hopper, IDA and older imported dossiers retain unknown origin when no such
facts were observed. Display spelling alone, including `EntryPoint` or `FUN_`
prefixes, does not establish whether a name was generated.

When a provider omits symbol origin, `left_observations` and `right_observations`
also admit independent artifact-bound format-owned symbol Evidence for the side's
exact binary (`sha256`, format, architecture and Mach-O universal slice):

- `inspect_macho` corroborates locally defined addressed exports whose exact
  address falls inside a single executable `S_REGULAR` section with
  `S_ATTR_PURE_INSTRUCTIONS`. Re-exports, non-executable data sections (such as
  `__DATA,__data`), non-instruction sections (`__TEXT,__cstring`, `__TEXT,__const`,
  `__TEXT,__stubs`) and header symbols outside any section are excluded.
- `inspect_macho_function_starts`, when supplied alongside `inspect_macho`,
  combines compatible pages for the same slice, corroborates observed
  `LC_FUNCTION_STARTS` entries, excludes `LC_DATA_IN_CODE` ranges, and refutes
  absent addresses only when combined pages cover every `0..total_starts-1`
  entry with complete decode coverage and a valid `__TEXT` anchor. Partial or
  truncated pages never refute addresses outside the examined page.
- `inspect_binary_layout` corroborates linked ELF `.symtab` and `.dynsym`
  `STT_FUNC` symbols placed inside an allocated executable file-backed section;
  `STT_OBJECT`, `STT_NOTYPE`, `STT_TLS`, `STT_GNU_IFUNC`, undefined symbols and
  relocatable (`ET_REL`) section offsets are excluded.
- `inspect_native_exports` corroborates ELF `type: "function"` exports with
  valid UTF-8 names and non-zero `st_value`; `object`, `tls`, `ifunc` and `other`
  exports are excluded, and PE export tables are refused because they do not
  distinguish functions from data exports.

Format-owned symbol corroboration requires exact canonical address and exact
source name agreement. Rebased inventories whose addresses differ from the
binary's static virtual addresses, non-default address spaces, stripped binaries,
conflicting generated/named or function/non-function observations, and names
observed at additional addresses outside the supplied inventory remain unmatched.
Provider-scoped observations (`list_names`, `procedure_info`, `read_bytes` and
`analyze_function`) still require the inventory's exact target, provider,
analysis profile and document context; cross-provider observations from another
disassembler remain refused even for the same target digest. Corroborated members
cite the format Evidence IDs in `evidence_links`, while `source_coverage` keeps
inventory completeness `unknown`.

Authentic Evidence selected for the wrong side, role, target, provider, profile,
architecture, slice or document returns an input error naming the selected field
or observation index. Re-select compatible observations; authentication or
contradictory producer facts retain their separate integrity failures.

For unmatched candidates, optionally supply `left_observations` and
`right_observations`. `procedure_info` or existing `analyze_function` dossiers
give exact inclusive body ranges; `read_bytes` supplies memory bytes. An MCP
`analyze_function` summary reply is not a dossier: pass its
`parent_evidence_id` as a `retained-evidence` reference instead. Observations
must belong to the side's exact target/provider/profile and document context.
Adjacent, consistent overlapping and partially returned reads compose by their
observed extent; conflicting intervals remain gaps. A byte match requires every
body byte, equal total size, equal ordered range lengths, a unique SHA-256
fingerprint and the same known architecture. Extents are never guessed from the
next entry, and relocations are not normalized. A larger mapped read can serve
several observed bodies; only needed ranges need to be captured.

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
  --evidence_output matching-bundle.json --json
```

Each summary's `normalized_result.parent_evidence_id` names the complete
inventory in its bundle. Without `--detail summary`, `list-procedures --json`
prints the complete Evidence, which the request can carry inline as `left` or
`right`.

`source_bundle` resolves exact references from authenticated local bundles.
Default summary requires `evidence_output`, retaining full matching Evidence and
its selected source closure, including transitive Evidence links across supplied
bundles. Missing dependencies fail with an integrity error; unrelated records
are omitted. Publication never overwrites. Set `detail: "complete"`
in the JSON for all groups inline. Import the bundle into MCP for views, or
extract its matching Evidence record to a JSON file for the existing CLI
`inspect-analysis-view` `evidence-file` source. Input bundles are unchanged.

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
