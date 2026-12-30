# VS Code extension packages

`inspect_vsix_package` / `inspect-vsix-package` reads one selected local
`.vsix` as a ZIP and reports package identity from `extension.vsixmanifest`
and `extension/package.json`, activation events, a contributes summary, and a
contents inventory. It does not install the extension, execute anything in it,
or contact a marketplace.

```bash
rea inspect-vsix-package /absolute/path/to/demo.hello-1.2.3.vsix --json
```

## Delivery budget

With `detail` omitted, the CLI returns the complete report inline when it
fits the [agent result budget](../../reference/limits-and-recovery.md#agent-result-budget).
MCP uses the same budget when the session retains Evidence and offers
`inspect_analysis_view` for paging. Other MCP sessions return complete
Evidence subject to the transport limit.

A report above the budget can return a summary when the summary fits and can
be retained. It keeps identity, engine, target platform, entry points, signature
presence, coverage, and counts of activation events, commands, contents,
interesting members and limitations. If the summary is withheld, the CLI
prints the delivery facts and MCP returns `resource_constraint` with the
paging call at `details.reported_limits.agent_budget.next`.

Follow `delivery.next` when present to page the retained report. If the CLI
returns `delivery.retained: "not-retained"`, use `delivery.rerun.retained` to
rerun and save the report, or `delivery.rerun.complete` to rerun and print it
inline.

Use `--detail complete` on the CLI or `detail: "complete"` on MCP to request
the full report inline even above the budget. The MCP transport limit still
applies. In an MCP session with retention, `detail: "summary"` requests the
summary directly. For explicit CLI summary delivery, combine `--detail summary`
with `--evidence_output` to save the complete report as a bundle.

```sh
rea inspect-vsix-package /absolute/path/to/demo.hello-1.2.3.vsix --detail summary --evidence_output /absolute/path/vsix.json --json
```

The CLI resolves relative paths against the caller's working directory; MCP requires
an absolute filesystem path. See the shared [caller-selected paths](../../reference/mcp-contracts.md#caller-selected-paths) contract for
the recorded selection:

```json
{
  "name": "inspect_vsix_package",
  "arguments": { "path": "/artifacts/demo.hello-1.2.3.vsix" }
}
```

## Observations

The inline Evidence result contains the artifact path, SHA-256, and byte length.

`vsix_identity` reports `id`, `version`, `publisher`, `target_platform`,
`display_name`, and `description` as present in `extension.vsixmanifest`.
The display name and description are reported even when the manifest omits
its `Identity` element.
`package_identity` reports `name`, `publisher`, and `version` as present in
`extension/package.json`. Missing fields are `null`. When a unique
vsixmanifest or package.json cannot be selected, that identity is `null`.
`identity_disagreements` lists fields whose values differ between the two
manifests.

`engine` reports the `Microsoft.VisualStudio.Code.Engine` property and
`engines.vscode` range, with `disagreement` when both are present and differ.
For the engine, extension dependencies, extension pack and extension kind,
REA uses the first nonempty value of each XML property. If a later nonempty
value differs, `limitations` names the conflicting property even when the
first value agrees with `package.json`.

`target_platform` is the vsixmanifest Identity `TargetPlatform`.
`entry_points.main` and `entry_points.browser` report the lookup results
under `extension/`. When `present` is true, find every row in `contents` with
the returned `path`. It can differ from the manifest spelling.

For example, if `main` is `"./entry.js"`, both `extension/entry.js` and
`./extension/entry.js` have the logical path `extension/entry.js`. The
report can show `present: true` and complete inventory coverage even when
those two members contain different bytes. Compare their stored `name`
and `uncompressed_size` and check `limitations` before attributing code to
a single member.

The same collision on `extension/package.json` has a different effect.
REA requires a unique package manifest, so `package_identity` and
`entry_points.main` are both null even when one copy declares a main file.

For example, suppose `extension/package.json` declares `"main": "./out"`
and the archive contains both `extension/out/start.js` and
`extension/out/index.js`. If `extension/out/package.json` declares
`"main": "./start.js"`, REA selects `extension/out/start.js`. Change only
the nested declaration to `"main": "./missing.js"` with no such file and
REA falls back to `extension/out/index.js`. Both results have
`present: true`. Compare the returned path with the nested declaration
before concluding that the packaged entry matches the intended file.

For `browser`, the web extension host keeps a trailing slash when it joins
the path. With no filename extension, it appends `.js` to that path.
For example, `"./out/web"` selects `extension/out/web.js`, while
`"./out/web/"` looks for `extension/out/web/.js`.

`activation_events` keeps the first occurrence of each nonempty string
in `activationEvents`, preserving whitespace. Only the exact strings
`*` and `onStartupFinished` have `eager: true`.

For example, `["*", "*", "* ", "onStartupFinished"]` produces three
rows. The repeated `"*"` contributes one row, while `"* "` contributes
a separate row with `eager: false`. In the CLI summary, check
`summary.normalized_result.summary` for `activation_event_count: 3` and
`eager_activation_event_count: 2`. These counts describe the retained
events, so they cannot reveal duplicate declarations.

`contributes` lists contribute key names and counts.
A single `commands`, `configuration` or `keybindings` object counts as one
entry, as VS Code accepts one entry or a list for these keys. `contributes` also
has a capped command list (`commands_total` and `commands_omitted` keep the
remainder). The command row preserves a nonblank title, including its surrounding
whitespace. For an exact `%key%` title, `default_title` records the matching
default string from `extension/package.nls.json` when available within the
manifest budget. A title such as `" %key% "` stays literal.

For `menus`, the count in `contributes.keys` measures the number of
menu locations declared. For example, two commands listed under
`"editor/title"` alone give a count of 1. Adding `"commandPalette": []`
raises it to 2 without adding any menu items. To count placements, read
the arrays under `contributes.menus` in `extension/package.json`.
`commands_total` counts command declarations independently.

If `default_title` is missing, check `limitations`. REA applies
`max_manifest_bytes` separately to reading the default catalog and to the
combined JSON string sizes of the titles it returns. Each use of a translation
counts again. For example, suppose two commands share the only catalog
entry, a string of 3,000 lowercase letters `a`. At 2,048 bytes the catalog
exceeds the limit. At 4,096 bytes both commands appear but only the first
gets a `default_title`. Retry this example with `--max-manifest-bytes 8192`
to recover both translations.

`extension_dependencies` and `extension_pack` keep both
manifests' declared ids and a `disagreement` flag. A side is `null` when its
manifest was missing or could not be read, and `disagreement` is only true
when both sides were read.

Before treating `disagreement: false` as agreement, check both arrays.
When both are present, REA compares sets of case-sensitive IDs. For
example, suppose the vsixmanifest declares `one.a,two.b` in
`Microsoft.VisualStudio.Code.ExtensionDependencies`.

| `extensionDependencies` in package.json | Reported `package_json` | `disagreement` |
| --------------------------------------- | ----------------------- | -------------- |
| `["two.b", "one.a"]`                    | `["two.b", "one.a"]`    | `false`        |
| `["one.a", "one.a", "two.b"]`           | `["one.a", "two.b"]`    | `false`        |
| `["ONE.a", "two.b"]`                    | `["ONE.a", "two.b"]`    | `true`         |
| `[]`                                    | `[]`                    | `true`         |

Use the original manifests to check for repeated declarations. The
reported arrays keep the first occurrence of each ID.

`capabilities.untrusted_workspaces` /
`virtual_workspaces` and `enabled_api_proposals` come from package.json when
present. `extension_kind` is the package.json `extensionKind`. When
package.json declares none, it is the vsixmanifest
`Microsoft.VisualStudio.Code.ExtensionKind` property, which vsce also writes
without a declaration by deducing it from fields such as `main` and `browser`.
`assets` lists vsixmanifest Asset Type/Path pairs and whether each path is
present in the ZIP.

`signatures.p7s` and `signatures.manifest` are true when
`extension.signature.p7s` or `.signature.manifest` is present. Presence is
not verification.

`contents` lists file ZIP members with the stored ZIP `name`, a logical
`path` (backslashes as `/`, leading `./` removed), uncompressed and compressed
sizes, an `encrypted` flag, a path-derived `kind`, and `traverses`. Directory
markers are omitted. Encrypted members are listed and not extracted.
`interesting_members` lists native addons, wasm modules, executables, shell
scripts, and nested archives with byte length, SHA-256 when hashed, and
`classification` `observed` (magic bytes) or `inferred` (name or Unix
executable bit). Member kinds are ZIP-name and magic conventions, not a
runtime load inventory.

### Check the basis for a member classification

The hash budget can change how a member is classified. For example,
suppose `extension/module.wasm` and `extension/other.dat` contain the
same 128 bytes beginning with the WebAssembly magic. Compare the two
reports for this package.

```sh
rea inspect-vsix-package demo.vsix --max-member-bytes 127 --detail complete --json
rea inspect-vsix-package demo.vsix --max-member-bytes 128 --detail complete --json
```

At 127 bytes, `interesting_members` lists `module.wasm` as `inferred`
with `sha256: null`. At 128 bytes it reports `observed` with a digest.
Both files appear in `contents`, but `other.dat` stays outside
`interesting_members` in both reports. Check the full member list
before concluding that every file with a particular signature was found.

## Limits and failures

The selected file is limited to 64 MiB by default (512 MiB maximum). At most
4096 ZIP entries are inventoried by default (65536 maximum). Each of
`extension.vsixmanifest` and `extension/package.json` is limited to 1 MiB by
default (16 MiB maximum); exceeding that budget fails without partial success.
Interesting members are hashed up to 1 MiB by default (16 MiB maximum);
exceeding that budget lists the member without a digest. Invalid ZIP input
fails without a partial inventory. A file that ends inside the ZIP signature,
or inside the fixed record a complete signature opens, reports `truncated` at
offset 0 with `field: "header"`. `required_bytes` is 4 for the signature and
the record size otherwise, for example 30 for a local file header.

Two per-call controls bound the work of building a manifest in memory. Each
defaults to 1,048,576. Select a positive integer for each budget.

- `max_xml_nodes` (`--max-xml-nodes`) counts elements, attributes, text,
  CDATA, comments and processing instructions in `extension.vsixmanifest`.
  The maximum is 1,572,864. Large XML trees can use considerably more
  memory than the file itself.
- `max_json_values` (`--max-json-values`) counts object keys, scalar values,
  arrays and objects separately for each JSON document. For example,
  `{"name":"hello"}` counts as three. The same budget applies independently
  to the main package, the default title catalog and a directory entry
  point's `package.json`. The maximum is 2,097,152 per document.

If a primary manifest exceeds its count, increase the control named in
`details.limit` and retry. Counting stops at the first excess, so
`details.reported_limits.lower_bound` can be smaller than the full count.
Increasing the byte budget alone does not change this limit. If the count
already exceeds the maximum, select a smaller package. A title catalog or
directory entry point over budget leaves the inventory available with a
limitation. REA preserves untranslated titles and leaves a directory entry
point unresolved without guessing an index file.

When the same key appears twice in one JSON object, REA uses its last
value. For each inspected `package.json`, `limitations` identifies the
first repeated key by the zero-based UTF-16 offset of its opening quote in
the decoded text. This includes nested objects and directory entry points.

Missing, malformed, path-traversal, or duplicate-name members succeed with
the ZIP inventory and explicit limitations. A vsixmanifest DOCTYPE is
unsupported. This workflow does not install extensions, verify signatures, or
execute bundled code. Package identity and contributes metadata are
publisher-provided and do not establish extension safety.

Evidence retains only caller-selected controls; execution resolves omitted budgets
from the documented defaults. See the shared [per-call resource policy](../../reference/limits-and-recovery.md#per-call-resource-policies-and-selection).
