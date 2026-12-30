# NuGet packages

`inspect_nuget_nupkg` / `inspect-nuget-nupkg` reads one selected local `.nupkg`
as a ZIP and reports package identity, dependency groups, and a contents
inventory from the `.nuspec` and related package files. It does not restore the
package, execute anything in it, or contact a NuGet feed.

```bash
rea inspect-nuget-nupkg /absolute/path/to/Demo.Package.1.2.3.nupkg --json
```

With `--detail summary --evidence_output /absolute/path/nupkg.json`, the CLI
saves the complete Evidence as a new bundle and prints a summary view with the
package identity, license, repository, selected `.nuspec`, coverage, and counts
of dependency groups, dependencies, contents and limitations. MCP
`detail: "summary"` returns the same summary and retains the complete Evidence
in the session.

With `detail` omitted, the CLI returns the complete inventory when it fits
the [agent result budget](../../reference/limits-and-recovery.md#agent-result-budget).
Larger packages can produce delivery facts without a summary. To page a
saved inventory, pass `delivery.next.arguments` to `inspect-analysis-view`.
If the CLI saved no copy, rerun with `--evidence_output` and a new path.

MCP applies the budget in sessions that retain Evidence and offer
`inspect_analysis_view`. If the summary and delivery facts together exceed
the budget or the summary cannot be retained, follow
`details.reported_limits.agent_budget.next` in the `resource_constraint`
error to read the retained package inventory. Explicit `detail: "complete"`
bypasses the agent budget. The MCP transport limit still applies.

The CLI resolves relative paths against the caller's working directory; MCP requires
an absolute filesystem path. See the shared [caller-selected paths](../../reference/mcp-contracts.md#caller-selected-paths) contract for
the recorded selection:

```json
{
  "name": "inspect_nuget_nupkg",
  "arguments": { "path": "/artifacts/Demo.Package.1.2.3.nupkg" }
}
```

## Observations

The inline Evidence result contains the artifact path, SHA-256, and byte length.

`identity` reports `id`, `version`, `authors`, `description`, and
`development_dependency` as present in
the `.nuspec` metadata. Authors and description follow NuGet's first eligible
leaf rule with case-insensitive local names. Empty leaves and ordinary
whitespace-only leaves are skipped. Whitespace preserved by CDATA or
`xml:space` can occupy the first slot and yield `null` even when a later leaf
has text. For nonblank authors and descriptions, `xml:space="preserve"` keeps
leading and trailing whitespace. Descendants inherit this setting until
`xml:space="default"` resets it. The package ID and version use their
case-sensitive names in the metadata namespace. `development_dependency` is the
`<developmentDependency>` metadata element read as `true` or `false` without
regard to case, as NuGet reads it for the whole package; it is `null` when the
element is absent or holds other text. Missing fields are `null`. In
the `.nuspec` and OPC relationships, XML end-of-line handling maps CRLF and
lone CR to LF. When no `.nuspec` can be selected, `identity` is `null`.

When REA reads the metadata, one limitation lists any [required fields](https://learn.microsoft.com/en-us/nuget/reference/nuspec#required-metadata-elements)
with no readable value. These are `id`, `version`, `authors` and `description`.
NuGet allows a symbol package to omit `authors`. When the manifest declares
`<packageType name="SymbolsPackage" />` under `packageTypes` with the default
type version (`0.0`), missing authors remain `null` without a warning.
ZIP inventory coverage can still be complete even when the package ID is missing.
For example, inspect a package whose only member is `Demo.nuspec`
with `rea inspect-nuget-nupkg mixed.nupkg --detail complete --json`.

```xml
<package><metadata>
  <Id>Demo</Id>
  <version>1.2.3</version>
  <Authors>Me</Authors>
  <Description>Test</Description>
</metadata></package>
```

The result has `coverage.status: "complete"`, `nuspec.path: "Demo.nuspec"`
and `identity.id: null`. Both `identity.authors` and `identity.description`
contain their text. Changing just the opening and closing `Id` tags to
`id` gives `identity.id: "Demo"`. Check the selected XML before falling
back to a package ID inferred from a filename.

`license` reports the `.nuspec` license element. `type` is `expression` or
`file` after a case-insensitive match, and `null` for missing or unrecognized
types. `value` is the element text. `repository` reports `type`, `url`, `commit`,
and `branch` attributes when a repository element is present. Absent elements
stay `null`.

For a file license, REA compares `license.value` from the package root with
the ZIP file inventory. It treats both slash styles alike, removes leading
`./`, and accepts a leading slash on the declaration. NuGet's ZIP names may
contain percent escapes, so REA decodes the inventoried path once for
comparison. The report preserves the declared and inventoried paths.

REA reports an empty declaration, no matching inventoried path, multiple
matches, or a match that differs only in ASCII case. If it finds no match and
a ZIP path cannot be decoded, it reports that uncertainty. The check only
reads the inventory.

Transport URL userinfo is excluded, with `url_credentials_redacted` marking
that exclusion; a URL whose credential span cannot be located is `null` with
that flag set. Other URL spelling and query values are preserved. OPC
relationship diagnostics apply the same exclusion.

`dependency_groups` lists each `.nuspec` dependency group with its
`target_framework` and dependencies (`id`, `version` range as spelled,
`include`, `exclude`). Ungrouped dependencies appear
as a group with `target_framework: null` when the `.nuspec` has no `<group>`.
Beside NuGet `<group>` elements, in any `<dependencies>` element, they are omitted and
a limitation gives their count: NuGet's restore-time reader ignores them, and
`nuget pack` refuses that mix. Version ranges are recorded as text; restore
results are unknown.

When migrating a report that read `development_dependency` from each
dependency row, check `identity.development_dependency` once per package.
For example, `<dependency id="Lib" version="2.0" developmentDependency="true"/>`
adds no flag to the `Lib` row. The package field stays `null` without a
metadata declaration. Adding `<developmentDependency>false</developmentDependency>`
under `<metadata>` sets it to `false` and leaves the row unchanged.

Check the XML namespace before treating a group as a NuGet declaration.
For example, suppose the package uses the default NuGet namespace and
contains these dependencies.

```xml
<dependencies xmlns:ext="urn:example">
  <ext:group targetFramework="net8.0">
    <ext:dependency id="Grouped" />
  </ext:group>
  <dependency id="Declared" version="1.0" />
</dependencies>
```

The foreign group leaves `Declared` visible with `target_framework: null`.
Bind `ext` to the same namespace as the package instead and the result
changes to `Grouped` under `net8.0`, with one omitted ungrouped dependency
in `limitations`. The prefix itself can stay the same.

`contents` lists file ZIP members with the stored ZIP `name`, a logical `path`
(backslashes as `/`, leading `./` removed), uncompressed and compressed sizes,
an `encrypted` flag, and a `path`-derived `role` (`lib`, `ref`, `runtimes`,
`native`, `analyzers`, `build`, `buildTransitive`, `buildMultiTargeting`,
`buildCrossTargeting`, `content`, `contentFiles`, `tools`, `nuspec`, `opc`, or
`unknown`). `buildCrossTargeting` is the deprecated folder name that NuGet still
imports as multi-targeting build files, like `buildMultiTargeting`. `opc` marks
OPC packaging parts: `[Content_Types].xml`, `.rels` relationship parts, and
members under `_rels/` or `package/`, where `nuget pack` writes the core
properties `.psmdcp`. The `nuspec` role marks a `.nuspec` at the package
root. A nested `.nuspec` keeps its folder's role even when REA selects
it as the manifest through an OPC relationship. To find the ZIP row
that supplied the identity, match `contents[].path` to `nuspec.path`.
Directory markers are omitted. Encrypted members are
listed and not extracted.
Unflagged non-ASCII names use the ZIP CP437 fallback unless a valid Unicode Path
extra field supplies the name. For fallback names, limitations identify the
member, retain the exact raw filename bytes as hex, and mark the source encoding
as unverified. ASCII names, flagged UTF-8 names, and valid Unicode Path names do
not carry that uncertainty warning.

`nuspec` names the selected manifest path, decoded byte length, and whether it
came from an OPC `_rels/.rels` manifest relationship or a unique root `.nuspec`.
When selection is missing or ambiguous, `nuspec` is `null` and the inventory
still succeeds with a limitation. OPC part names match without regard to ASCII
case. Multiple equivalent ZIP member names leave the manifest ambiguous, even
when the target exactly spells one member name.

REA selects a single ZIP member across eligible OPC relationships with
Type `http://schemas.microsoft.com/packaging/2010/07/manifest`. Several
relationships can resolve to that same member.
`TargetMode` must be omitted or exactly `Internal` for
the relationship to select a package member. Both `Relationships` and
`Relationship` must use the OPC relationships namespace. The inspector skips
other child elements and considers eligible relationships beside them.

Check `nuspec.path` and `nuspec.source` to identify which member supplied
the package identity. For example, consider a ZIP containing `Root.nuspec`
and `content/Other.nuspec` with IDs `Root` and `Demo.Package`, respectively.

- With no eligible target, REA selects `Root.nuspec` with source
  `root-nuspec` and reports `identity.id: "Root"`.
- Targets `/CONTENT/OTHER.nuspec` and `/content/./Other.nuspec` both select
  `content/Other.nuspec` with source `opc-relationship`. The ID changes
  to `Demo.Package` while `Root.nuspec` still has the `nuspec` role.
- Change the second target to `/Root.nuspec` and the relationships select
  two different members. Both `nuspec` and `identity` become `null` even
  though only one manifest is at the root.
- A lone target `/content/Other.nuspec/` names a directory. It cannot select
  the file `content/Other.nuspec`, so REA reports the missing target and
  uses `Root.nuspec`.

## Limits and failures

The selected file is limited to 256 MiB by default (512 MiB maximum). Inspection
streams the file in fixed chunks for SHA-256 verification and reads only the
ZIP central directory and selected metadata members over the same verified file
handle without buffering the entire archive in memory. At most
4096 ZIP entries are inventoried by default (65536 maximum). Invalid ZIP input
fails without a partial inventory.

For `unsupported_target`, check `details.failure_kind`. A file containing
only the three bytes `50 4B 03` ends inside the ZIP signature. REA reports
`truncated` at offset 0 with `field: "header"`, `available_bytes: 3` and
`required_bytes: 4`. A file that holds the whole signature but ends inside
the fixed ZIP record it opens is also `truncated` at offset 0 with
`field: "header"`. `required_bytes` is that record's size, for example 30
for a local file header (`50 4B 03 04`) or 22 for an end-of-central-directory
record (`50 4B 05 06`). Obtain the complete package before retrying. A file
containing the text `PK example` instead yields `unrecognized`. Check that you
selected the intended package.

`max_nuspec_bytes` limits the uncompressed size of each metadata member
REA reads, separately for the OPC relationships part (`_rels/.rels`) and the
selected `.nuspec`. The default is 1 MiB per member (16 MiB maximum). An
oversized relationships part stops inspection before manifest selection,
even when the root `.nuspec` fits. If both members fit within the maximum, retry with
CLI `--max-nuspec-bytes` or MCP `max_nuspec_bytes` set to at least the larger
of the two sizes.

Missing, ambiguous, or malformed `.nuspec` members succeed with the ZIP
inventory and explicit limitations. This workflow does not restore packages,
verify signatures, or select assets the way `dotnet restore` would. Member
roles are folder conventions in ZIP names. Package identity, license,
repository, and dependency metadata are publisher-provided and do not establish
package safety.

Evidence retains only caller-selected controls; execution resolves omitted budgets
from the documented defaults. See the shared [per-call resource policy](../../reference/limits-and-recovery.md#per-call-resource-policies-and-selection).
