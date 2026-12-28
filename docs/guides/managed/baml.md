# WPF BAML documents

A WPF assembly compiles each XAML page, window and resource dictionary to BAML
and embeds it in its `<Assembly>.g.resources` set. Use
`rea inspect-baml view.baml --json` or MCP `inspect_baml` to decode one such
document without loading WPF, .NET or the document's own assemblies.

`inspect_artifact` recognises a file that starts with the MSBAML header as
`baml` and proposes `inspect_baml`. A 5- to 15-byte file that holds the start
of that header is recognised too, and `inspect_baml` reports it as truncated at
`details.field: "header"`. To reach the BAML of an application:

```sh
rea inspect-artifact App.exe --json
rea extract-artifact App.exe --output-root /absolute/assembly --json
rea extract-artifact /absolute/assembly/App.g.resources --output-root /absolute/views --json
rea inspect-baml /absolute/views/views/mainwindow.baml --json
```

With detail omitted, the CLI and a retaining MCP session that offers
`inspect_analysis_view` deliver the complete report inline when it fits the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget).
The summary of a larger report includes the artifact identity, format,
`class_name`, coverage and counts of assemblies, types, elements, bindings,
event handlers and resource references.

MCP delivers the summary when it fits the budget and can be retained. Use
`normalized_result.parent_evidence_id` with `inspect_analysis_view` kind
`evidence-json` to page the complete report. When the summary exceeds the
budget or cannot be retained, MCP returns `resource_constraint`. Follow
`details.reported_limits.agent_budget.next` to page the retained complete
report. MCP sessions without retention or paging return complete Evidence
within the transport limit.

The CLI can deliver a fitting summary even if `--no-retain` disables the cache
or a cache save fails. If `delivery.retained` is `"not-retained"`, follow
`delivery.rerun` to recover the complete report. An over-budget summary is
withheld and its delivery facts remain. Follow `delivery.next` when present
to page a saved report, or use `evidence_bundle.path` as an `evidence-file`
source. Combine `--detail summary` with `--evidence_output` to save the full
report to a path you choose.

`--detail complete` / `detail: "complete"` requests the full report inline
even when it exceeds the budget. `detail: "summary"` retains the complete
report and returns the summary without attempting inline delivery. Delivery
detail does not change decoding, coverage or the per-call limits below.

```sh
rea inspect-baml /absolute/views/views/mainwindow.baml --detail complete --json
```

The complete report contains:

- the BAML version, the declared assemblies and types, XML namespaces and
  their CLR mappings;
- `class_name`: `x:Class`, or the root element's type when the document
  declares it, which is how compiled BAML names the code-behind class;
- `elements`, in document order, each with:
  - its parent and depth;
  - its full type name;
  - the property element that holds it, such as `Grid.RowDefinitions`;
  - `x:Name`, its dictionary key and `x:Uid`;
  - the code-behind `connection_id` that `IComponentConnector.Connect`
    switches on;
- each element's `properties`, with:
  - the property as `Owner.Name`, so attached properties such as `Grid.Row`
    read as written;
  - the value as XAML would spell it;
  - the type converter or binary serializer the record names;
- `bindings`: `Binding` paths and `TemplateBinding` properties, with their
  target property and optional `element_name`, `mode`, `converter`, and
  `relative_source` clauses when present;
- `event_handlers`: routed and CLR event subscriptions correlated with their
  `element` index, `element_type`, `element_name`, `connection_id`, `event`,
  `handler`, and `class_name`;
- `resource_references`: `StaticResource` and `DynamicResource` keys, with
  the property that uses them.

Dictionary values carry the keys from the deferred key section. In a dictionary
without one, such as `Style.Resources`, each value carries the key recorded
inside it, and the last key wins when BAML records two. A
`StaticResource` that BAML stores by index is resolved to its key. A resource
key that is itself an object, such as a `ComponentResourceKey`, is written as
`{ComponentResourceKey ...}` with its arguments and properties. WPF's own
types, properties and strings are named from a table generated from a pinned
dotnet/wpf revision, recorded as `known_types_source`. Values that WPF stores
binary-serialized are decoded when the serializer is known:

- dependency property references;
- booleans;
- enum values, as their number;
- solid colours, as `#AARRGGBB`.

Path geometry and point collections, along with other binary-serialized values
whose serializer is unknown or whose payload shape is not accepted, are named by
serializer only. The property reports `value: null` and the serializer in
`converter`, adds a limitation and marks coverage `partial`. WPF system
resource keys (`SystemColors`, `SystemFonts`, `SystemParameters`) are shown by BAML ID with a
limitation. An ID used before its
declaration stays visible as `#type7` or similar, and coverage is then
`partial`. Unbalanced scopes also make coverage `partial`.

A dictionary key can match no value element. The .NET Framework 4 XAML compiler
writes such keys when `MergedDictionaries` holds an inline dictionary with a
style that has no `x:Key`, or that names its `TargetType` before `x:Key`. It
repeats the style's type key in the outer dictionary and moves the positions of
the other keys there. WPF loads the document, but looks up the wrong value or
none. REA assigns keys by their stored positions, lists the keys that match no
element in a limitation and marks coverage `partial`. Static resource
references in that dictionary are stored per key, so REA shows them as
`#staticResource0` or similar instead of a name.

A missing `class_name` can reflect record order. For example, run
`rea inspect-baml view.baml --detail complete --json` on a document
with no explicit `x:Class` whose root uses type ID 7. Compare the
`TypeInfo` declaration for `Demo.Window` with the root `ElementStart`.

| Declaration order      | `elements[0].type` | `class_name`  | `coverage.status` |
| ---------------------- | ------------------ | ------------- | ----------------- |
| Before the root starts | `Demo.Window`      | `Demo.Window` | `complete`        |
| After the root starts  | `#type7`           | `null`        | `partial`         |

Both reports can list `Demo.Window` under `types` with `id: 7`.
The later declaration leaves the earlier reference unresolved. Check
`limitations` for that ID before concluding that the document contains
no class information.

If a window lacks its closing record, check whether the decoder reached
`DocumentEnd`. With `DocumentEnd` present, the report keeps the window in
`elements`, marks `coverage.status` as `partial` and counts open scopes in
`limitations`. Any bytes after `DocumentEnd`, including whitespace, are
counted as unread and also make coverage partial.

If the stream ends between records before `DocumentEnd`, inspection fails
with `details.failure_kind: "truncated"` and `details.field: "DocumentEnd"`.
The file hash in `details.partial_observation` identifies the input. Recover
the complete BAML resource before retrying to get the element tree.

The per-call budgets are:

- `max_file_bytes`: 16 MiB by default, up to 64 MiB.
- `max_records`: 262,144 by default.
- `max_elements`: 16,384 by default.
- `max_text_bytes`: 64 MiB of reported names and values by default, counting
  a declared name again for every record that uses it.

A malformed or truncated stream fails without partial success. This
includes a property scope outside an element and deferred content past its
section. A reader version other than 0.96 and an exhausted budget also fail
without partial success. A budget failure names the
parameter to raise.

### When the text allowance exceeds the file size

Check `details.limit.parameter` if a small document returns
`resource_constraint`. The report can repeat a long assembly name for
every type that refers to the same assembly ID.

For example, a 1,211-byte document declares a 1,032-byte ASCII assembly
name once and references it from eight types. A 4,096-byte text allowance
works for a document with just one of those types but fails for all eight.
With `max_text_bytes` named in the error, this retry returns all eight
types for the example.

```sh
rea inspect-baml ./app.baml --max-text-bytes 16384 --json
```

Raising `max_file_bytes` or requesting a summary leaves the decoding
allowance unchanged.

The record layouts follow dotnet/wpf
[BamlRecords.cs](https://github.com/dotnet/wpf/blob/bddc4298f5d714c9bc5d8a7441a14ef415c4be32/src/Microsoft.DotNet.Wpf/src/PresentationFramework/System/Windows/Markup/BamlRecords.cs)
and
[Baml2006Reader.cs](https://github.com/dotnet/wpf/blob/bddc4298f5d714c9bc5d8a7441a14ef415c4be32/src/Microsoft.DotNet.Wpf/src/PresentationFramework/System/Windows/Markup/Baml2006/Baml2006Reader.cs).
