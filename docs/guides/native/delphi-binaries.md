# Delphi and C++Builder executables

`inspect_delphi_binary` / `inspect-delphi-binary` reports whether one local
PE executable or DLL was built by Delphi or C++Builder and reads the classes
and forms the compiler left in it: class names, parents, instance sizes,
published methods and fields, and each form's components, properties and
event handlers. It does not execute the file and does not need Delphi.

```bash
rea inspect-delphi-binary /absolute/path/to/app.exe --json
```

The CLI resolves relative paths against the caller's working directory. MCP
requires an absolute filesystem path:

```json
{
  "name": "inspect_delphi_binary",
  "arguments": { "path": "/artifacts/app.exe" }
}
```

## Verdict

`verdict.markers` lists the structures found:

| Marker          | Structure                                                 |
| --------------- | --------------------------------------------------------- |
| `packageinfo`   | the `PACKAGEINFO` RT_RCDATA resource, decoded or stopped  |
| `dvclal`        | the `DVCLAL` RT_RCDATA resource                           |
| `tpf0_forms`    | at least one binary form stream decoded completely        |
| `vmt_tobject`   | a validated `TObject` VMT, which has no parent            |
| `vmt_hierarchy` | a validated class whose parent is another validated class |

`status` is `identified` when `packageinfo`, `vmt_tobject` or `vmt_hierarchy`
is present. Free Pascal and Lazarus also write `TPF0` form streams, so forms
and `DVCLAL` alone are `unknown` with `unknown_reason`
`insufficient_markers`. Without any marker the reason is `packed` when the
image has UPX or MPRESS sections (`packer_sections`) and `no_markers`
otherwise. Unpack a packed image with the packer's own tool first.

`producer` is the producer `PACKAGEINFO` records: `delphi` or `c++builder`,
or null without a decoded or stopped `PACKAGEINFO`.

## PACKAGEINFO

`package_info` decodes the resource as `SysUtils.GetPackageInfo` reads it:
`flags`, `module_type` (`executable`, `package`, `library`), `producer`
(`delphi`, `c++builder`, `pre-delphi-4`, `undefined`), the runtime packages
in `requires`, every unit compiled into the module in `units`, and a
package's `dcp_name`. Module flags 0 and 3 identify executables, 1 a package,
and 2 a library. The 3 encoding also occurs in compiler-emitted executables;
the original flags remain in the report. A resource that does not decode is reported with
`status` `malformed` and its `reason`, keeping the flags and the `requires`
and `units` entries read before the damage; `flags`, `module_type` and
`producer` are null only when the flags themselves are truncated. A malformed
resource still does not count as the `packageinfo` marker or name the
producer in the verdict. `max_package_entries` (default 65536)
bounds the `requires` and `units` entries together; when it runs out,
`status` is `stopped` with `stop_reason` `max_package_entries`, the flags are
complete, and the entries read before the stop are kept.

## Classes

The reader finds a class by the VMT self-pointer: the first slot of a Delphi
VMT holds the address of the class reference, a fixed number of slots
further on. Each candidate is reported only when every field the reader uses
validates: a class-name ShortString, an instance size of at least one
pointer, table pointers that are nil or land in the image, and a parent that
is nil only for `TObject`. A layout that does not validate is not reported;
`vmt.coverage` counts the `candidates` found and those `rejected`.

`layout` names the slots before the class reference. The offsets are
explicit in the reader:

| `layout`        | Slots | Self-pointer | Class name | Seen in                       |
| --------------- | ----- | ------------ | ---------- | ----------------------------- |
| `win32-19-slot` | 19    | -76          | -44        | Delphi 3 to 2007 (System.pas) |
| `win32-22-slot` | 22    | -88          | -56        | Delphi 2009 and later         |
| `win64-22-slot` | 22    | -176         | -112       | XE2 System.pas                |
| `win64-25-slot` | 25    | -200         | -136       | current Win64 compilers       |

Each class reports `vmt_rva` and `vmt_offset` (the class reference),
`instance_size`, `parent` (`resolved` with the parent's name and VMT,
`unresolved` with the cell that holds an imported parent, or `none` for
`TObject`), `unit_name` from the class's RTTI when it names the same class,
`published_methods` (name and RVA) and `published_fields` (name, instance
offset and the field's class when it is a validated class). `tables` says
whether each table was absent, decoded, malformed or stopped; a malformed or
stopped table keeps the entries read before it.

The scan reads every file-backed section except the resource section. An
address that another section maps to different file bytes, or declares to hold
zeros, is not read, so a class there is not reported.
`max_classes` (default 16384) stops it. Classes can share a method or field
table, so `max_published_members` (default 262144) bounds the published
entries decoded across all classes; the tables it stops are marked
`stopped`. Either way coverage is `partial`, and `stop_reason` names the
control.

## Forms

Each RT_RCDATA resource that starts with `TPF0` is a binary form stream.
Value tag 21 is decoded as a double only when PACKAGEINFO or validated VMTs
establish Delphi/C++Builder structures. Otherwise it stops with
`unknown_dialect`, preserving earlier properties: Lazarus uses that tag for a
Unicode string. Shared value tags remain readable without a known producer.
Each language of an entry is its own form. `forms.resources` lists each entry
that holds a form once, by name or ID, and a form names its entry by
`resource_index`, so an entry's name is not repeated for every language. A
form reports its `resource_index`, `language`, file range and `status`:

- `decoded`: the whole stream;
- `malformed`: decoding failed at `error.offset`; the objects, properties
  and list, set and collection elements read before are kept;
- `stopped`: `max_form_objects` or `max_form_properties` ran out
  (`stop_reason`), or values nested deeper than 32 levels;
- `not_decoded`: an earlier form spent the budget.

`max_form_properties` counts each property and each list element, set
element and collection item, so a long list cannot outgrow it.

When a later read fails, for example because `max_file_bytes` runs out on a
large form, the failure keeps the stages already read as its partial
observation: PACKAGEINFO, DVCLAL, the classes and the forms decoded so far.
A scan or form the inspection had not reached reports `stop_reason`
`inspection_failed`.

`objects` is the component tree, flattened: each object has `index`,
`parent`, `class_name`, `name`, the `inherited` and `inline` flags,
`child_pos`, file `offset` and `properties`. A property `value` has a
`type`:

| `type`       | Fields                                                                          |
| ------------ | ------------------------------------------------------------------------------- |
| `integer`    | `width` (8, 16, 32) and `value`                                                 |
| `int64`      | `value` as a decimal string                                                     |
| `float`      | `encoding` (`extended`, `double`, `single`, `currency`, `date`), `value`, `hex` |
| `string`     | `encoding` (`ansi`, `utf-8`, `utf-16le`), `text`, and `hex` when `text` is null |
| `ident`      | `value`, such as `alClient` or a handler name                                   |
| `boolean`    | `value`                                                                         |
| `nil`        |                                                                                 |
| `set`        | `values` and `terminated`                                                       |
| `binary`     | the file `offset` and `bytes` of the data, such as a picture                    |
| `list`       | `items`, each a value of the types above, and `terminated`                      |
| `collection` | `items`, indices into the form's `collection_items`, and `terminated`           |

`terminated` is false when the form stopped or failed inside that value: its
elements are those decoded before that point, and the rest are missing.

ANSI strings record no code page, so an ANSI string outside ASCII has a null
`text` and its bytes in `hex`.

`event_handlers` lists the properties whose ident value names a published
method of the form's class or one of its resolved ancestors, with the
method's RVA. They are bound only when exactly one validated class has the
form's root class name (`root_class_vmt_rva`) and `max_classes` did not stop
the scan, since a class it did not reach could share that name.

## Delivery and limits

Without `detail`, the result is the complete Evidence when it fits the agent
result budget. A larger result is retained and replaced by a summary with the
verdict, `PACKAGEINFO` header, scan coverage, class and table counts, class
counts by unit and each form's status, root class and counts.
`inspect_analysis_view` with kind `evidence-json` pages the complete record.
Pass `detail: "complete"` to return it directly.

`max_file_bytes` (default 64 MiB) bounds the bytes read: the headers, the
scanned sections, the resource directory and the RT_RCDATA resources read.
The file may be larger. `max_entries` (default 16384) bounds the resource
directory entries examined; a resource tree that cannot be read completely
fails rather than being reported without forms.

Not read: extended RTTI, published properties, virtual and dynamic method
tables, text DFM resources, and Free Pascal VMTs, which have no
self-pointer.

To look up symbols or source lines in a saved MAP file, use
[`inspect_delphi_map`](delphi-map.md). To find string literals in the code, use
[Ghidra](../../providers/ghidra-provider.md#delphi-string-literals).
