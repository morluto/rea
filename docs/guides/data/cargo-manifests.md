# Offline Cargo manifest inventory

`inspect_cargo_manifest` reads one local `Cargo.toml`. It inventories declared
packages, dependencies, target-specific tables and features; the facts describe
declarations, not resolved, downloaded or compiled dependencies.

This version deliberately stops at a single manifest:

- `Cargo.lock` is not read, so no resolved version, checksum or lockfile source
  identifier appears in the result.
- Workspace member manifests are not opened. `[workspace.dependencies]` entries
  in the supplied manifest are inventoried as declarations, and a member's
  `workspace = true` entry is reported as inherited rather than resolved to the
  workspace requirement.
- Cargo, build scripts, proc macros and dependency code are never executed, and
  no registry or network request is made.
- Target conditions such as `cfg(windows)` are recorded verbatim and are not
  evaluated for the current host.

If a dependency table specifies no version, `path`, `git` or `workspace` source,
REA reports `invalid-dependency-declaration` and skips that dependency.

A [virtual workspace](https://doc.rust-lang.org/cargo/reference/workspaces.html#virtual-workspace)
has no root package. It can declare shared dependencies in
`[workspace.dependencies]`. Root dependency tables, `[target]` and
`[features]` require a package. REA retains their declarations, reports
`invalid-manifest-form` once per misplaced table and marks coverage
`partial`. All target conditions share one diagnostic at `/target`.

REA also flags misplaced `[lib]`, `[badges]`, `[lints]`, `[hints]`,
`[[bin]]`, `[[example]]`, `[[test]]` and `[[bench]]` sections without
inventorying their contents. Multiple binaries share one diagnostic at
`/bin`. A single table such as `[bin]` is also flagged. Declare the target
as `[[bin]]` in a package manifest. Use `[workspace.lints]` for shared lints.
Malformed values such as `lints = 1` or `bin = false` also produce
`invalid-manifest-form` and make coverage `partial`.

## Declaration shape

The inventory includes defaults. For example, `serde = "1"` yields
`default_features: true`, `optional: false` and `registry: null`. For
`serde = { workspace = true }`, the `default_features` key is still present
with a value of `null` because REA does not resolve workspace inheritance.

| fact               | meaning                                                                                                                       |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `dependency_key`   | identity of the table pointer and manifest key                                                                                |
| `dependency_id`    | source-scoped identity, including the manifest digest                                                                         |
| `name` / `alias`   | package name and the manifest key when it was renamed                                                                         |
| `source`           | `registry`, `git`, `path`, `workspace` or `unknown`                                                                           |
| `source_detail`    | path, Git URL with `rev`/`tag`/`branch`, or the `registry` value                                                              |
| `registry`         | the alternate registry name or index URL declared beside any source, or `null`                                                |
| `optional`         | `true` only for an explicit `optional = true`, otherwise `false`                                                              |
| `default_features` | the declared boolean, or `null` when invalid or unsupported. When omitted, `null` for `workspace = true` and `true` otherwise |
| `declared_by`      | `package` or `workspace`                                                                                                      |
| `target`           | the `cfg(...)` or target triple from the containing table                                                                     |
| `source_pointer`   | JSON Pointer into the parsed manifest                                                                                         |

`cargo package` replaces a dependency's `registry` name with a
`registry-index` URL, because the name exists only in the author's Cargo
configuration. REA reports that URL in `registry`, without a user name or
password written before the host. A packaged manifest with
`registry-index = "https://example.test/index"` therefore yields
`registry: "https://example.test/index"`, while the author's original yields
the name. `registry: null` means that neither key holds a string. Cargo refuses
a dependency that declares both keys, unless it sets `workspace = true`. REA
keeps the name and reports `invalid-dependency-declaration` for the refused
form.

[Cargo](https://doc.rust-lang.org/cargo/reference/workspaces.html#the-dependencies-table)
allows a member to inherit a regular or build dependency with
`workspace = true, optional = true`. Cargo rejects `optional = true` in
`[workspace.dependencies]` and on development dependencies, including
target-specific and inherited ones. REA keeps the declaration and reports
`invalid-dependency-declaration` at its source pointer, leaving coverage partial.

For a direct dependency, `rev`, `tag` and `branch` require a `git` source.
Only one may be set. For example, `tool = { version = "1", rev = "abc" }`
keeps the registry requirement and reports `invalid-dependency-declaration`.
A Git row with multiple selectors keeps them in `source_detail` and also
reports a diagnostic. Both cases leave source coverage partial. An inherited
`workspace = true` entry does not establish a local Git source.

For editions through 2021, the legacy `[project]` table also declares a package.
The source pointer stays `/project`. If both tables appear, `[package]` takes
precedence. Edition 2024 and later reject the alias. When the edition is
inherited or unreadable, a diagnostic marks support for the alias as unknown.

`workspace.resolver` reports the first string declared in `[workspace]` or
the selected package table, in that order. For example, `resolver = 2`
in `[workspace]` produces an `invalid-manifest-form` diagnostic at
`/workspace/resolver` and leaves coverage partial. Use `resolver = "2"`
to declare the string. A non-string package resolver produces
`invalid-package-table` at its own source pointer.

Cargo accepts resolver strings `"1"`, `"2"` and `"3"`. Specify the field
in just one table. An unsupported string or a string in both `[workspace]`
and the selected package table produces `invalid-manifest-form` and partial
coverage. The reported string preserves what was written. If both tables
declare a string, the diagnostic points to `/workspace/resolver` and the
workspace value remains visible.

A package setting such as `edition` that is present but is neither a string nor a
`workspace = true` inheritance is reported as an `invalid-package-table`
diagnostic and kept as absent, so a malformed `edition` never silently becomes a
pre-2024 default: edition-dependent interpretation such as `default_features`
stays unknown while that diagnostic is present.

The [package workspace field](https://doc.rust-lang.org/cargo/reference/manifest.html#the-workspace-field)
points to a workspace root, for example `workspace = ".."` in `[package]`.
REA reports `invalid-package-table` at that field if it is not a string or
the same manifest also declares `[workspace]`. Coverage becomes partial.
`is_workspace_root` still records whether the table exists. REA never opens
the referenced workspace.

For [edition 2024 or later](https://doc.rust-lang.org/edition-guide/rust-2024/cargo-table-key-names.html),
Cargo rejects `dev_dependencies` and `build_dependencies`, including in
target-specific tables. REA keeps the declarations and records an
`invalid-dependency-table` diagnostic at the original table's pointer.
Earlier editions can still use the underscore spellings; an inherited or
unknown package edition does not establish that the spelling is invalid.

The report always spells the dependency field `default_features`. In
`Cargo.toml`, use `default-features`. For example, an entry in the package's
`[dependencies]` table with
`version = "1"` and only the legacy `default_features = false` yields
`false` in edition 2021. It yields `null` in edition 2024 or when
`edition.workspace = true`. Check `diagnostics` at the dependency's
`source_pointer` to distinguish an unsupported spelling from an unknown
edition. If both spellings appear, the hyphenated value takes precedence
even when the legacy key triggers `invalid-dependency-declaration`.

For `[workspace.dependencies]`, REA does not apply the root package's
edition to this spelling. The same legacy declaration returns `false`
without an edition warning even when the root package uses edition 2024.

`source_coverage` states what was not examined (`lockfile`, `resolution`,
`workspace_member_manifests`) and its `status` is `partial` whenever a
diagnostic was recorded.

Check `diagnostics` for `unsupported-manifest-form` at `/patch` or `/replace`.
REA leaves those source overrides out of the inventory and marks coverage
partial. For example, if `[dependencies]` declares `helper = "1"` and
`[patch.crates-io]` points `helper` at a Git repository, the dependency row
still describes the registry declaration. Read the override in the supplied
`Cargo.toml` before drawing conclusions about the dependency's source.

## Check a dependency diagnostic against the inventory

An `invalid-dependency-declaration` diagnostic can refer to a retained
row or a skipped one. Match its `source_pointer` against the dependency
rows and read the message before interpreting defaults.

For example, inspect this manifest with `inspect_cargo_manifest`.

```toml
[package]
name = "demo"

[dependencies]
serde = { version = "1", optional = "yes", features = 7 }
```

REA retains the row because it can identify the source. The row reports
`optional: false` and `features: []`, the same values as if both fields
were omitted. The diagnostic at `/dependencies/serde` identifies the two
invalid fields and `source_coverage.status` is `partial`.

Replacing the declaration with `serde = { optional = true }` gives the
same diagnostic code at the same pointer, but there is no dependency
row. The message identifies the missing source.

## Compare declarations across revisions

First match the manifests by project and path. Two unrelated packages can
both declare `json` under `[dependencies]` and produce the same
`dependency_key`. Use that key to match rows within the selected manifest,
then compare `name`, `alias`, `requirement`, `source`, `source_detail`,
`registry`, `features`, `optional` and `default_features`. For a Git
dependency, changing only `rev` changes `source_detail` even when the key,
package name and version requirement stay the same.

For example, start with `json = { package = "serde_json", version = "1" }`.

- Changing only a comment changes the manifest digest and `dependency_id`
  while leaving the dependency declaration unchanged.
- Replacing `serde_json` with another package keeps `dependency_key` because
  the declaration still occupies `/dependencies/json`.
- Renaming the key from `json` to `data` changes `dependency_key` even if
  both declarations name `serde_json`.

### Comparing Git URLs and local paths

Check `source` before comparing `source_detail`. For example, consider
these two dependencies in the same package.

```toml
[dependencies]
tool = { git = "https://alice@example.test/tool", tag = "v1" }
local = { path = "//build@cache/helper", version = "1" }
```

The Git row reports `https://example.test/tool tag=v1`. Changing only
`alice` to `bob` changes the manifest digest and `dependency_id` but leaves
`source_detail` unchanged. Check the original manifest if the account
matters. The path row preserves `//build@cache/helper` verbatim, including
the text before `@`. Review local paths before sharing the inventory.

## Inspect a manifest over MCP

Call `inspect_cargo_manifest` with the absolute local path to the manifest.
A relative path returns `invalid_request`.

```json
{
  "name": "inspect_cargo_manifest",
  "arguments": { "path": "/artifacts/Cargo.toml" }
}
```

In `normalized_result.dependencies`, use `source_pointer` to distinguish
declarations with the same name. For example, a single manifest can contain
both `serde = { workspace = true }` under `[dependencies]` and
`serde = "1.0.200"` under `[workspace.dependencies]`. The row at
`/dependencies/serde` has `source: "workspace"` and `requirement: null`.
The row at `/workspace/dependencies/serde` has `source: "registry"` and
`requirement: "1.0.200"`. Keep both rows when comparing declarations.

`max_file_bytes` and `max_fact_bytes` each default to 32 MiB and accept values
from 1 byte up to 256 MiB. Raising `max_file_bytes` allows reading a larger
manifest without raising `max_fact_bytes`. A virtual workspace with only
`resolver = "3"` needs two fact bytes for that string. A duplicate resolver
also costs the diagnostic message and source pointer, while the second
string is omitted. REA charges retained facts before storing them, so a
manifest small enough to read can still be refused
with `details.limit` for `max_fact_bytes` rather than silently truncated;
because parsing stops at the first excess inventory step, that refusal omits
`required_value`. When an observed file size fits within 256 MiB, a file-size
refusal reports it as `details.limit.required_value` for `max_file_bytes`. A
larger file reports `details.refusal.kind: "fixed_ceiling"` and its observed size.

The manifest must be UTF-8 TOML. Bytes that are not TOML text at all (a NUL
byte, invalid UTF-8) are typed `invalid_format` input failures. A file that is
TOML text but is not a Cargo manifest (duplicate tables, malformed syntax, no
package or workspace table) is a `malformed` target failure that names the
file to repair or replace; neither yields a partial inventory.
