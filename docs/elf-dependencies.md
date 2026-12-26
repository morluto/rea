# ELF dynamic dependencies

`inspect_elf_dependencies` / `inspect-elf-dependencies` answers which libraries
one selected local ELF32/ELF64 `ET_EXEC` or `ET_DYN` image declares it needs to
load, which search paths and interpreter it names, which GNU symbol versions it
requires, and which undefined `.dynsym` imports carry a `library@version` when
that join is known. It reads the file without executing it and does not invoke
the dynamic loader, `ldd`, or a disassembler.

```bash
rea inspect-elf-dependencies /absolute/path/to/program --json
```

The CLI resolves relative paths against the caller's working directory. MCP
requires an absolute filesystem path and preserves that exact selection:

```json
{
  "name": "inspect_elf_dependencies",
  "arguments": { "path": "/artifacts/program" }
}
```

Relocatable objects are not this inventory; use `inspect_kernel_module` for
Linux kernel modules. Core dumps are not this inventory; use
`inspect_recorded_crash`.

## Observations

The inline Evidence result contains the artifact path, SHA-256, and byte length.
`needed[]` lists every `DT_NEEDED` entry in dynamic-table order, including
duplicate names. An unreadable name stays null and retains its string-table
index. If that index has no backed string location, its diagnostic points to
the dynamic-table entry. `dynamic.soname` is the `DT_SONAME` string when that
tag is present. `dynamic.rpath` and `dynamic.runpath` keep the raw `DT_RPATH` /
`DT_RUNPATH` string, the `:`-split entries without dropping empties, and any
`$ORIGIN`, `$LIB`, or `$PLATFORM` tokens as written, including `${...}` forms.
Those tokens are not expanded against the host filesystem.

Count `DT_NEEDED` records when choosing `--max-needed`. For example,
suppose an ELF image declares `liba.so`, `liba.so` and `libb.so` in
that order. The first two records share one string-table offset.

```sh
rea inspect-elf-dependencies demo.elf --max-needed 2 --json
rea inspect-elf-dependencies demo.elf --max-needed 3 --json
```

The first call returns `resource_constraint` with
`details.limit.parameter: "max_needed"`. The second returns three
`needed` rows. The two `liba.so` rows have the same `name_offset`
and distinct indices 0 and 1. Keep both when reconstructing the
declaration order. A count of unique library names would understate
the required budget.

`dynamic.flags` and `dynamic.flags_1` decode `DT_FLAGS` and `DT_FLAGS_1` into
named bits (`BIND_NOW` / `NOW`, `ORIGIN`, `PIE`, `NODEFLIB`, and the other
documented `DF_*` / `DF_1_*` names). Unrecognized bits stay numeric.
`interpreter` is the `PT_INTERP` path when that program header is present.

`version_requirements` walks `.gnu.version_r` / `DT_VERNEED`: each needed file
and its required version names, hashes, weak flags, and version indices.
`derived_version_maxima` is a derived per-namespace maximum over GNU-style
`NAME_x.y` requirement strings (for example the highest `GLIBC_x.y`) and is
labelled `evidence_kind: "derived"`. Names that do not match that pattern stay
out of the derived set. `version_definitions` summarizes the image's own
`.gnu.version_d` names and the `VER_FLG_BASE` flag.

`imports[]` lists undefined `.dynsym` symbols. When `.gnu.version` is present,
each import keeps its version index, hidden bit, and a resolved
`library@version` when one matching verneed record supplies both strings.
Index 0 and 1 stay `unversioned`. An unreadable library or version name leaves
the corresponding import `unknown` while preserving the readable string.
Conflicting requirements for a single index also remain `unknown`.
For `DT_VERSYM`, the reader keeps the contiguous prefix of complete slots
that share one unambiguous file translation. It stops at the first slot that
cannot be admitted, even if later slots map independently. Later import
versions remain unexamined and coverage is `partial`.

A version maximum alone cannot establish a minimum runtime version.
For example, consider an image with these two requirements for
`libc.so.6` and a single import, `puts`, at version index 2.

| Version index | Name          | `flags.weak` |
| ------------- | ------------- | ------------ |
| 2             | `GLIBC_2.2.5` | `false`      |
| 3             | `GLIBC_2.34`  | `true`       |

Running `rea inspect-elf-dependencies ./program --detail complete --json`
reports `GLIBC_2.34` in `derived_version_maxima` even though the only
import resolves to `GLIBC_2.2.5`. Clearing the weak flag on index 3
leaves the maximum unchanged. Check `version_requirements.files[].versions`
for the flag and `imports[].version` for the symbols using each index.

When a GNU version requirement or definition is located through its dynamic
address alone, decoding stays inside the starting load's contiguous
file-mapped prefix. A conflict later in that span leaves earlier complete
records available and limits the reported range to the admitted bytes.

Check `coverage.status` before interpreting an empty `imports` array. On a
stripped image without `SHT_DYNSYM`, REA needs a symbol count from `DT_HASH`
or `DT_GNU_HASH`. If both are missing, or the only hash table is a GNU table
with all buckets empty, REA reports `partial` coverage and a
`table_unavailable` issue for the symbol count. The `needed` array can still
list every declared library even though the imports remain unknown.

A separate debug file, such as one written by `objcopy --only-keep-debug`,
declares `PT_DYNAMIC` but keeps none of its bytes. REA then reports `partial`
coverage and marks both GNU version tables `unreadable`. The empty `needed` and
`imports` arrays do not describe the program, so inspect the original binary
instead. The version tables are also `unreadable` when the dynamic table ends
before `DT_NULL` without declaring them.

A missing `PT_DYNAMIC` is an observed empty load-time dependency inventory. It
is not proof another overlay or container carried dynamic linking metadata.
`DT_*` entries are the load-time facts. A section header can locate a table
when its starting address, mapped file offset, and declared size or entry
width agree. A plain gap in load coverage can still allow recovery from the
section's file bytes. A different file translation or declared zero-fill in
the requested span prevents that recovery. A disagreeing section is reported
as an issue and the `DT_*` declaration is used. An admitted symbol-section
header can still name its string table when the symbol rows are unreadable. When section headers are
stripped, tables are located from `PT_DYNAMIC` and `DT_*` virtual addresses
through `PT_LOAD`. Coverage is `partial` when a table cannot be located or a
string cannot be read. Complete coverage never retains issues.

## Limits and failures

The selected file is limited to 64 MiB by default (512 MiB maximum). At most
1024 `DT_NEEDED` entries, 4096 GNU version records, 65536 undefined
dynamic symbols, and 262144 dynamic symbol-table / `DT_GNU_HASH` entries are
examined by default (1048576 / 1048576 / 4194304 / 4194304 maximum).
Omitted budgets use these defaults during analysis and stay omitted in
Evidence parameters. Explicitly selecting a default value records that choice.
GNU hash decoding binds bucket, bloom, and symbol entry counts to
`max_dynamic_symbols`; it yields between bounded steps so cancellation can stop
the walk. Declared header counts and `.dynsym` totals report `required_value`;
a chain walk that stops before the end of the table omits `required_value`.
`max_imports` counts only retained undefined dynamic symbols.
`.dynsym` iteration yields every 4096 entries so large symbol tables remain
cancellable.
Exceeding a named budget fails with no partial success. Decoded dynamic
strings share one scan and retained-text budget fixed by the admitted image
length, so names repeated by many rows can exceed that length and stop the
parse; this derived budget has no runtime override, and raising `max_file_bytes`
does not admit repeated references inside the same image. A failure after the file was read keeps its
path, SHA-256, and byte count as a partial observation. Cyclic `vn_next` /
`vna_next` chains, duplicate unique dynamic tags, and malformed ELF headers
return no complete inventory. Extended program counts, section counts, and
section-name indices are resolved through inactive section zero using the shared
ELF declaration reader. Invalid escape values and tables that extend past the
file are rejected before an inventory is returned. Header traversal uses
64 KiB batches and yields between them for cancellation. Section lookup retains
only the table kinds used by the inventory and follows string-table links by
their original section indices.

For a short input, check `details.failure_kind` before requesting more
bytes. A prefix of the ELF magic or the four magic bytes alone gives
`truncated` with `field: "identification"` and `required_bytes: 16`.
A short file that differs from the magic is `unrecognized`.

Once all 16 identification bytes are present, REA checks the ELF class
before requesting the rest of the header. For example, with a valid
little-endian ELF64 identification and no further bytes,
`inspect-elf-dependencies` reports `truncated` at `offset: 0` with
`field: "header"`, `available_bytes: 16` and `required_bytes: 64`.
Changing only the class byte at offset 4 to 1 selects ELF32 and requires
52 bytes. A class byte of 0 gives `malformed` at the same file length.
Appending bytes cannot correct that class value.

Each dynamic string and `PT_INTERP` path is scanned for its terminator across at
most 65536 bytes. A scan-limit issue means the admitted extent continues beyond
the checked bytes. If the scan reaches the end of the extent without a
terminator, the issue identifies an unterminated string. Unreadable strings and
tables that cannot be located from section headers or `DT_*` tags yield partial
coverage with `issues`.
When the symbol count from `DT_HASH` or `DT_GNU_HASH` exceeds the located
`.dynsym` table, only the symbols inside that table are read and coverage is
partial. A GNU version chain whose links and declared count
disagree keeps the records read before the conflict, marks that table
`unreadable`, and reports partial coverage. `$ORIGIN`, `$LIB`, and `$PLATFORM` remain unexpanded.
Derived version maxima do not establish ABI compatibility.

With `detail` omitted, the CLI and MCP return the complete inventory inline
when it fits the
[agent result budget](reference/limits-and-recovery.md#agent-result-budget),
which defaults to 32,768 compact JSON bytes. A larger result can use a
retained summary when the summary fits and can be retained. MCP budgeted
delivery requires a session with Evidence retention and paging. The summary
keeps the identity, counts, and source coverage. The complete inventory
remains available for `inspect_analysis_view`.

When budgeted delivery withholds the summary, the CLI prints the retention
and paging details. MCP returns `resource_constraint` with the paging call
at `details.reported_limits.agent_budget.next`.

`detail: "complete"` requests the full inventory inline even when it exceeds
the agent result budget. The MCP transport limit still applies.
`detail: "summary"` requests the summary explicitly. On the CLI, pass
`--evidence_output` to save the complete Evidence bundle.

```sh
rea inspect-elf-dependencies /absolute/path/to/program --json
rea inspect-elf-dependencies /absolute/path/to/program --detail summary \
  --evidence_output /absolute/path/to/dependencies.bundle.json --json
```

Query `inspect_analysis_view` with `kind: "elf-dependencies"` and
collection `needed`, `versions`, `definitions`, `maxima`, or `imports`, using
exact names (namespaces for `maxima`), `name_prefixes` such as `["Py"]`, or
original indices, selected fields, and matching-row pagination. With both
`names` and `name_prefixes`, a row must match both. `coverage.total` counts
every matching row, so `limit: 1` returns a count. Collection `issues` accepts original indices and
pagination only; its rows are returned whole and have no name filter. Summaries and pages report
version-definition and derived-maximum counts; those rows are paged through
their own collections.

This workflow does not execute the image, invoke the dynamic loader, or resolve
`DT_NEEDED` paths against the host filesystem.
