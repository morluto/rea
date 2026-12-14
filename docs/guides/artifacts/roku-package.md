# Roku developer packages

`inspect_roku_package` / `inspect-roku-package` reads one selected local Roku
developer package (the ZIP you sideload in developer mode) and reports the
channel manifest, the SceneGraph component graph, and a line index of each
BrightScript file. It does not sideload, run, or contact a device.

```bash
rea inspect-roku-package /absolute/path/to/channel.zip --json
```

The CLI resolves relative paths against the caller's working directory. MCP
requires an absolute filesystem path:

```json
{
  "name": "inspect_roku_package",
  "arguments": { "path": "/artifacts/channel.zip" }
}
```

A signed `.pkg` built by the Roku packager is encrypted and is not a ZIP. It
fails as unrecognized input; this workflow does not decrypt it.

## Observations

`manifest` is the root `manifest` member and its decoded size, or `null` when
the package has none. `identity` holds `title`, `major_version`,
`minor_version`, `build_version`, `version` (the three parts joined when all
are digits), `ui_resolutions`, and `bs_const` constants with their boolean
value (`null` when the text is not `true` or `false`). Identity uses the first
value of each key. `manifest_entries` keeps every `key=value` line in order
with its line number and original text (`raw`), including keys this workflow does not interpret. Lines
that are not `key=value` pairs and repeated keys are reported as limitations.

`components` lists each `components/**/*.xml` whose root is `<component>`:
`name`, `extends`, whether `extends` names another component in the package
(`extends_component`), the line of the `<component>` tag, interface fields
(`id`, `type`, `onChange`, `alwaysNotify`, `alias`) and functions, and
`<script uri>` includes. A `pkg:/` URI resolves from the package root and a
bare URI from the XML file's folder; `present` says whether that member exists.
URIs with another scheme (`libpkg:`, `common:`, `http:`) resolve to `null`.
Inline `<script>` text is counted in `inline_scripts` and not indexed.
`duplicate_component_names` and `extends_cycles` report names declared more
than once and components that extend each other in a loop.

`source_files` indexes every `.brs` member line by line: named functions and
subs with start and end lines, the distinct names each one writes before `(`,
`observeField` / `observeFieldScoped` registrations (field and handler when
they are string literals, otherwise `null`), and `CreateObject` calls that
create `roUrlTransfer`, `roStreamSocket`, or `roDataGramSocket`. Comments and
string contents are ignored. The calls are candidates read from text, not a
resolved call graph; `callFunc`, `eval`, and handlers named by strings are not
followed. `entry_points` lists `Main`, `RunUserInterface`, and
`RunScreenSaver` definitions.

`contents` inventories file members with sizes and a path-derived kind
(`manifest`, `brightscript`, `scenegraph_xml`, `image`, `font`,
`nested_archive`, `unknown`); `member_kind_counts` totals them.
`unparsed_members` lists members that were not read and why: encrypted, path
traversal, duplicate path, above `max_source_bytes`, the package-wide decode
budget spent, not UTF-8, malformed XML, XML nested past the depth allowance,
or a nested archive. Encrypted and traversing members are reported whatever
their kind. Each also adds a limitation.

## Budgets

| Parameter            | Default | Effect                                                                                               |
| -------------------- | ------- | ---------------------------------------------------------------------------------------------------- |
| `max_file_bytes`     | 64 MiB  | Package bytes read; larger files fail.                                                               |
| `max_entries`        | 4096    | ZIP entries inventoried; more fail without partial success.                                          |
| `max_manifest_bytes` | 64 KiB  | Decoded manifest bytes; a larger manifest fails.                                                     |
| `max_source_bytes`   | 1 MiB   | Decoded bytes per `.brs` or component XML; larger are listed; also bounds XML nodes.                 |
| `max_report_bytes`   | 64 MiB  | JSON bytes of indexed functions, calls, components and inventory; more fail without partial success. |

When `max_entries` is omitted, the `artifact.member_count` setting supplies a
configured count, capped at 65,536 entries. With no override or launch seed,
Roku keeps its 4,096-entry default. When `max_report_bytes` is omitted,
`producer.output_bytes` supplies a configured retained-output budget, clamped
to 1 KiB–512 MiB; Roku's unset default remains 64 MiB. Explicit per-call values
take precedence. Use `update_analysis_settings` to change these settings for
subsequent MCP operations, or `REA_ARTIFACT_MEMBER_COUNT` and
`REA_PRODUCER_OUTPUT_BYTES` for new CLI invocations. A refusal reports the
effective control and value.
