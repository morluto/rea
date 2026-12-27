# Deno compile executables

`inspect-artifact` inventories a `deno compile` executable. `extract-artifact` writes the embedded virtual files through the existing safe output tree. Neither operation runs the executable or the Deno runtime.

```sh
rea inspect-artifact ./app --json
rea extract-artifact ./app --json
```

In MCP, open the executable with `open_binary`, then call `inspect_artifact`. Use `detail: "summary"` for a large virtual filesystem and `inspect_analysis_view` to page retained Evidence.

The recognized carriers are a `d3n0l4nd` section in the Mach-O `__SUI` segment, an Intel Mach-O `<~sui-data~>` trailer, an ELF `PT_NOTE` or `SHT_NOTE` owned by `SUI` with type `0x53554901` and descriptor name `d3n0l4nd`, and a PE `RT_RCDATA` resource named `D3N0L4ND`. These are structural layouts. The metadata JSON has no Deno version field, so the compiler version stays unknown unless another record establishes it. Other layouts, including older eszip trailers, are unsupported.

When a Mach-O file contains two `d3n0l4nd` sections in `__SUI`, check
the section bytes before interpreting the virtual file count. Two
identical sections describing a single `main.ts` yield one `main.ts`
occurrence and can give complete coverage.

If the sections store different file data, `inspect-artifact --json`
returns `unsupported_target` with `details.format: "deno-standalone"`
and `details.failure_kind: "malformed"`. The reason identifies the
conflicting declarations. REA cannot select one section by its position
or combine the files from both.

The PE probe follows the DOS header's PE offset and reads the declared header
records and matching resource directories by file position. After confirming
the resource name, it reports malformed ranges separately from the fixed
65,536-entry inspection allowance. It validates the declared extent of a
different-length name without reading that name's bytes.

The ELF probe skips malformed section tables, including tables with a reserved
direct `e_shnum` count, and still checks independently readable program
headers. A program note that confirms the Deno carrier alongside such damage
produces a format error.

Root metadata reports the carrier, entry point, argv, V8 flags, permission options, unstable configuration, application name, self-extracting marker, virtual-filesystem case sensitivity, and the npm snapshot byte length. The npm snapshot is not decoded. Each virtual file is one occurrence with its logical path, size, and SHA-256. Transpiled output, CJS export analysis, and source maps are separate occurrences beside that file. Each has the same `index` as the file and its own `role`. A region normally has the logical path of the file plus a `.deno-*` suffix. When that path belongs to another stored file, the region moves to an indexed path such as `deno-vfs/0.vfs-transpiled`; if a stored VFS entry already occupies the `deno-vfs` root, the indexed root is the first free `deno-vfs-<n>` instead. Read the reported `logical_path` instead of building it from the file name. They are not linked by `parent_occurrence_id`, which follows directories and expanded containers. Symlink targets stay recorded path parts and are never followed.

`Metadata.env_vars_from_env_file` holds values from a compile-time `--env-file`, and `ca_data` holds certificate bytes. Inventory retains the variable names and values, certificate bytes, counts, and byte lengths in local Evidence, so sharing that Evidence shares them. Extraction does not write them as files.

A virtual filesystem that cannot be listed reports `vfs_listing` as `unsupported` and leaves inventory and extraction coverage unknown, because its files are not examined.

A listed filesystem can also have unknown coverage. Run
`rea inspect-artifact ./app --detail complete --json` and find the
`inventory_artifact` substep. In its `evidence.normalized_result`, compare
`coverage.status` with the root occurrence's `format_metadata`. For example,
these three ELF carriers have no remote modules and each inventory contains
only the root occurrence.

| Virtual filesystem                             | `vfs_listing` | `vfs_file_data_byte_length` | `coverage.status` |
| ---------------------------------------------- | ------------- | --------------------------- | ----------------- |
| Empty list and no file data                    | `listed`      | 0                           | `complete`        |
| Empty list with 20 unreferenced bytes          | `listed`      | 20                          | `unknown`         |
| Unsupported listing with 20 bytes of file data | `unsupported` | 20                          | `unknown`         |

In the second case, the inventory's `limitations` report the number of
bytes outside all virtual members, the range count and the first offset.
Those bytes have no separate entry. In the third case, the reader could
not determine which bytes belong to files.

Remote modules, redirects, and specifiers contribute counts and logical paths when their stored form is unambiguous. When it is not, they stay present with a byte length and an `unsupported` member listing. A module whose specifier is missing starts with an indexed `deno-remote/<index>` path and still exposes its stored bytes. A resolved specifier keeps its logical path when that path can be used. Colons, backslashes, and control characters in a specifier are percent-encoded in the logical path, so `http://localhost:8000/mod.ts` becomes `deno-remote/localhost%3A8000/mod.ts`. Percent escapes in a logical path use uppercase hex. If a module’s initial path or one of its stored region paths conflicts, the reader tries an indexed path using a shared namespace suffix. The suffix starts at zero (`deno-remote`) and advances through `deno-remote-<n>` until the required paths fit. Later fallback searches resume at that suffix. Use the reported `logical_path` to locate the stored bytes. `source_path` keeps the original specifier. A remote specifier is indexed the same way when a path component exceeds 255 UTF-8 bytes or the logical path exceeds 512 UTF-8 bytes, counting the `.deno-*` suffix of its stored regions. Unsafe, deep, or over-long virtual names use `deno-vfs/<index>` (or the first free `deno-vfs-<n>` root when `deno-vfs` is occupied) under the same rule and retain the original spelling when it fits the name allowance. A descendant does not present its own name as a complete source path when an ancestor spelling was dropped.

A fixed-width field cut by the end of a confirmed section is truncated.
The error reports the section-relative offset and the available and required
bytes. A declared payload length that overruns the section is malformed.

For the eight-byte `d3n0l4nd` markers, compare the remaining bytes with
the expected prefix. For example, `rea inspect-artifact app --json`
distinguishes these three-byte endings in a confirmed Deno section.

| Bytes left | Marker position    | Reported error                                                   |
| ---------- | ------------------ | ---------------------------------------------------------------- |
| `d3n`      | Opening or closing | `details.failure_kind: "truncated"`, 3 bytes available of 8      |
| `d3x`      | Closing            | `details.failure_kind: "malformed"`                              |
| `d3x`      | Opening            | `artifact_operation_failed` with `details.reason: "unavailable"` |

Only the first case can be explained by the end of the section cutting
the marker short. For a cut closing marker, `details.offset` points to the
start of that marker within the section.

A confirmed section that cannot be parsed fails closed and does not fall through to a plain native inventory. An Intel Mach-O sentinel inside a confirmed trailer payload is data of that payload, so an Intel Deno executable stored as a virtual file does not replace the app that stores it. Trailers side by side with different bytes fail closed. A file is confirmed only by its carrier name, so an unrelated native file with malformed tables keeps its native inventory. That inventory does not establish that the file holds no Deno section.

Named allowances are in [Deno compile sections](#deno-compile-sections). Synthetic tests cover the carriers and malformed declarations. Run `npm run verify:deno:standalone` for a local Deno compile of the host and, when the compiler can produce them, Linux, Windows, and Intel macOS targets. Deno is a fixture producer only and is not installed by REA. The produced executable is not run.

Layout reference: Deno `cli/lib/standalone/binary.rs` and `cli/lib/standalone/virtual_fs.rs` at 2.9.8, with libsui 0.16.4 section placement.

## Deno compile sections

Admission budgets are per-call fields of `artifact_limits.deno` on
`inspect_artifact` and `extract_artifact`; a refusal reports the field in
`details.reader_limit` ([artifact reader admission](reference/limits-and-recovery.md#artifact-reader-admission)).
Defaults: `metadata_json_bytes` 8 MiB of metadata JSON, `vfs_header_json_bytes`
32 MiB of virtual-filesystem header JSON, `table_records` 100,000 records in
each specifier, redirect, and remote table, `specifier_text_bytes` 8 MiB,
`remote_body_bytes` 256 MiB of remote module bodies, `vfs_entries` 100,000
directory, file, and symlink records, and `vfs_name_units` 32 million UTF-16
code units across the source path built for every entry, directories
included, and retained symlink parts. The walk stops at 512 nested levels
(`MAX_DENO_VFS_DEPTH`), a fixed recursion bound that protects the call stack.
A name longer than 4,096 UTF-16 code units is indexed and is not retained. A
logical path deeper than `path_parts` (256), a name that is not a safe
relative path, a path component longer than 255 UTF-8 bytes
(`MAX_DENO_PATH_COMPONENT_BYTES`, POSIX `NAME_MAX`), or a logical path longer
than 512 UTF-8 bytes (`MAX_DENO_LOGICAL_PATH_BYTES`, half of the Darwin
`PATH_MAX`) uses an indexed path and keeps the original spelling when that
spelling is within the name allowance. Component and path lengths include the
`.deno-*` suffix of the stored regions a member has. A descendant has no source
path when an ancestor spelling was not retained. Cancellation is checked before
the virtual-filesystem walk. The walk does not yield, so it does not observe a
cancellation that arrives while it is running; `vfs_name_units` bounds its
work. The combined logical path tree admits `path_nodes` (250,000) distinct
prefixes, and `retained_bytes` admits 256 MiB of retained header and entry
metadata. `artifact_limits.expanded_bytes` bounds the sum of referenced member
lengths; omitted, it is the shared artifact expansion budget with a 256 MiB
floor.

Carrier location claims a file only after it confirms the carrier name: a
`d3n0l4nd` section in the Mach-O `__SUI` segment, a `SUI` ELF note descriptor
named `d3n0l4nd`, a PE
`D3N0L4ND` resource, or an Intel trailer opening with `d3n0l4nd`. Before that,
malformed tables and exhausted search budgets leave the file with native
inventory, and that inventory makes no claim that the file holds no Deno
section. ELF location reads ELF and note headers, not the whole image, and does
not hash note descriptors. An ELF larger than 512 MiB is still located when
those headers fit. Program and section tables are read at their canonical record
size, so the 16-bit header count bounds each read at 65,535 records. A table
that cannot be read, or that uses extended program numbering, is skipped and
another table can still hold the note. At most 256 notes are examined
(`MAX_INSPECT_ELF_NOTE_ENTRIES`). A damaged table or the note ceiling is a
refusal only when a `SUI` note was also confirmed. Intel Mach-O trailer search
reads each scanned byte at most once and examines at most 64 `<~sui-data~>`
sentinels (`MAX_DENO_INTEL_TRAILER_SENTINELS`). The search continues past a
confirmed trailer, because an enclosing trailer can hold it as a stored file, so
reaching that allowance after a confirmation is a refusal. PE location walks the resource directories to the named payload and
does not read the image whole, so a PE of any size is located when the
`D3N0L4ND` payload is within the 512 MiB resource reader ceiling. A larger
payload, or a confirmed resource that cannot be resolved, is a named refusal.
Refusals name the boundary. There is no runtime override; additional host memory
or `NODE_OPTIONS` does not raise these ceilings. Duplicate-section verification
rejects unequal lengths before hashing, stops at the first digest mismatch,
and reads at most the carrier file size in aggregate
payload bytes. Overlapping copies that exceed that allowance are refused.
Environment-file values and CA certificate bytes are retained in local Evidence
with their counts and byte lengths. The npm snapshot length is retained and its
bytes are not decoded.
