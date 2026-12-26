# PE import and delay-load tables

`inspect_pe_imports` / `inspect-pe-imports` answers whether one selected local
PE32/PE32+ image declares an `IMAGE_DIRECTORY_ENTRY_IMPORT` table, which DLLs
and functions that table names, which delay-load descriptors are present, and
the pefile-compatible import hash of the standard import table. It reads the
file without executing it and does not require a Windows SDK or disassembler.

```bash
rea inspect-pe-imports /absolute/path/to/application.exe --json
```

The CLI resolves relative paths against the caller's working directory; MCP and
the advertised input schema require an absolute filesystem path. See the shared
[caller-selected paths](reference/mcp-contracts.md#caller-selected-paths) contract for the recorded selection:

```json
{
  "name": "inspect_pe_imports",
  "arguments": { "path": "/artifacts/application.exe" }
}
```

## Delivery

With `detail` omitted, complete Evidence is returned when it fits the
[agent result budget](reference/limits-and-recovery.md#agent-result-budget).
For larger inventories, a summary can include artifact identity, format, machine, bits,
architecture, `imphash`, `coverage` with its DLL and function counts, issue and
limitation counts, and `dlls`, one row per DLL in table order with its `name`,
`function_count` and `delay_load` flag. `dlls` keeps at most 16,384 serialized
bytes of rows. `dlls.omitted` counts the rows left out of that preview.

A missing summary is different from a shortened DLL list. If the summary
does not fit, the CLI can return just delivery facts and a bundle reference.
Use `delivery.next` to page the saved inventory. In a retaining MCP session
with `inspect_analysis_view`, a summary that cannot fit with the delivery
facts or cannot be retained produces `resource_constraint`. Follow
`details.reported_limits.agent_budget.next` to read the complete record.

Explicit `detail: "complete"` bypasses the agent budget. The MCP transport
limit still applies. The CLI accepts
`--detail summary --evidence_output /absolute/path/imports.json` to save the
complete Evidence and print the summary. `inspect_analysis_view` kind
`evidence-json` pages the complete record without reopening the image.

## Observations

The complete Evidence contains the artifact path, SHA-256, byte length and
the optional-header `image_base`. Each function row gives its import address
table slot as `iat_rva` and as `iat_va` (`image_base` plus `iat_rva`). `iat_va`
is relative to the `ImageBase` the file declares, which is where a provider
loads the image unless its database was rebased. Pass `iat_va` to `xrefs` and
other provider tools for a database at the file's base. For a rebased database,
such as an IDA database moved before REA attached, add `iat_rva` to the base
that provider reports for the image instead; REA does not observe that base
from the file.

For example, compare two PE32+ files that differ only in the optional
header's image base. Run `rea inspect-pe-imports sample.exe --json`
on each and find the second function in the first DLL. In this example
its lookup entry is at RVA 4144 and its IAT slot is at RVA 4168.

| `image_base`  | `ilt_rva` | `iat_rva` | `iat_va`      |
| ------------- | --------- | --------- | ------------- |
| `0x140000000` | 4144      | 4168      | `0x140001048` |
| `0x180000000` | 4144      | 4168      | `0x180001048` |

The JSON RVAs are decimal numbers. Convert 4168 to `0x1048` when
checking the sum in hexadecimal. Using 4144 (`0x1030`) would locate
the lookup entry instead. In these files, the change in `iat_va` comes
entirely from the declared base.

`import_directory` and `delay_import_directory` report the data directory RVA
and size, or `null` when a directory is absent or zero. Their `locations` are
the file spans actually read for the descriptor array and its terminator. When
consecutive descriptors map to discontiguous file bytes (for example across a
section boundary), each span is reported separately, and each becomes its own
Evidence file-offset range.
If the first descriptor cannot be examined, the directory declaration remains
present with no consumed `locations`, and coverage is partial. Descriptors,
thunks and NUL-terminated names stay within PE's 32-bit RVA space, including
PE32+ images. Like the Windows loader, descriptor walks continue to the null
descriptor past a short declared directory `Size`; that `Size` is reported in
`header_anomalies`. See
[PE header admission](guides/native/binary-diagnostics.md#pe-header-admission).

To locate the descriptors in a hex editor, use
`import_directory.locations`. For example, run
`rea inspect-pe-imports sample.exe --json` on a PE32+ image with one
20-byte DLL descriptor at file offset 1024 followed by a 20-byte null
descriptor. Compare two copies that differ only in the directory size.

| `import_directory.size` | `locations[0].offset` | `locations[0].bytes` | `header_anomalies`               |
| ----------------------- | --------------------- | -------------------- | -------------------------------- |
| 40                      | 1024                  | 40                   | Empty                            |
| 1                       | 1024                  | 40                   | `directory_size_below_structure` |

Both reads can have `coverage.status: "complete"`. Using the declared
size to copy the second table would keep only the first byte. The
40-byte span covers the descriptor and terminator. The function names
and thunks can lie elsewhere.

`machine` retains the original unsigned COFF value. `architecture` decodes
known machines, including ReadyToRun OS overrides when a CLI directory is
declared; that declaration does not establish valid CLR metadata or runtime
compatibility. Unrecognized machines retain `pe-machine-<decimal>` while their
import tables remain inspectable. A recognized machine whose width contradicts
the optional header is malformed.

Each `imports[]` item reports the DLL name, descriptor RVAs, and named or
ordinal functions with their IAT slots. When `original_first_thunk_rva` is
zero, REA reads the lookup entries from `first_thunk_rva` in the file. Each
function then has `ilt_rva: null` and retains its `iat_rva` and `iat_va`.
For example, a PE32+ image with two readable name imports at an IAT starting
at `0x1040` can report slots `0x1040` and `0x1048`, complete coverage and a
populated `imphash.md5` without a separate lookup table.

`delay_imports[]` reports RVA-based
delay-load descriptors separately. `imphash` is pefile's `get_imphash()` over
the standard import table only; delay-load rows do not participate. Ordinal
imports use pefile's ordinal name tables and otherwise its `ord<decimal>`
fallback.

`imphash.md5` is `null` with a `reason` whenever the value would not be
pefile's hash of this image: the standard import table is partial, or pefile
would read a different row sequence (names it treats as invalid or truncates,
ordinal 0, descriptors without functions, or tables its bounds and import
symbol cap truncate). Delay-load issues do not withhold the hash.

`coverage.delay_imports` counts decoded functions. Check the
`delay_imports` array for DLL descriptors even when that count is zero.
For example, run `rea inspect-pe-imports sample.exe --detail complete --json`
on an image with two ordinary imports from one DLL and one delay-loaded
function from `ADVAPI32.dll`. Clearing only the delay descriptor's
`import_name_table_rva` changes the result as follows.

| Delay name table | `coverage.status` | `coverage.examined_dlls` | `coverage.imports` | `coverage.delay_imports` |
| ---------------- | ----------------- | ------------------------ | ------------------ | ------------------------ |
| Valid            | `complete`        | 2                        | 2                  | 1                        |
| Zero RVA         | `partial`         | 2                        | 2                  | 0                        |

In the second result, `delay_imports[0]` still names `ADVAPI32.dll` with
`functions: []`. The `malformed_entry` issue explains why REA cannot
decode the functions. The standard imports and `imphash.md5` stay unchanged.

Import inspection uses a forensic file-backed RVA mapping that can include raw
alignment bytes beyond a section's `VirtualSize`. The hash compatibility check
compares the consumed spans with pefile's section selection and raw read bounds.
A matching hash describes that on-disk import stream.
[pefile 2024.8.26 section mapping](https://github.com/erocarrera/pefile/blob/v2024.8.26/pefile.py#L1104-L1201)

A missing import directory is observed absence of that table. It is not proof
the image never imported APIs through another table or overlay.

## Limits and failures

The reader reads at most 64 MiB by default (`max_file_bytes`, 512 MiB maximum;
see [read allowance](reference/limits-and-recovery.md#static-reader-read-allowance)), whatever the file size. At most
256 import and delay-load descriptors are examined by default (4096 maximum),
and at most 8192 functions across every table (262144 maximum). Malformed PE
headers and exhausted DLL or function budgets fail without partial success.
Decoded DLL and function names share 16 MiB of retained text by default
(`max_text_bytes`, 256 MiB maximum; CLI `--max-text-bytes`); exhausting it also
fails without partial success, and `max_file_bytes`, `max_dlls` and
`max_functions` do not raise it. A refusal for the DLL, function or name text
budget reports `details.limit` for its control (`max_dlls`, `max_functions` or
`max_text_bytes`), and `details.reported_limits.boundary` names the exhausted
allowance (`dlls`, `functions` or `retained_text`). See
[adjustable budget recovery](reference/limits-and-recovery.md#adjustable-budget-recovery).

The reader also limits each name to 4096 bytes. For example, a DLL name
of 4096 ASCII bytes followed by a NUL fits. At 4097 bytes the descriptor
remains in `imports` with `name: null`, `coverage.status` is `partial`, and
`issues` includes `name_unreadable`. Raising `--max-text-bytes` changes the
aggregate text budget only.

Unreadable DLL names, hint/name entries, thunks, or descriptors are reported as
partial coverage with `issues`. A descriptor whose required table RVA is zero (a
standard `FirstThunk`, or a delay-load import address or name table) is
reported as `malformed_entry` with no functions, never as a complete empty
inventory. A descriptor whose DLL name RVA is zero is reported as
`malformed_entry` with a `null` name rather than reading the image headers at
RVA 0 as the name; its functions are still listed. Delay-load descriptors that
store virtual addresses rather than RVAs are recorded as `unsupported_form` and
are not decoded.

This workflow does not resolve bound imports, loaded IAT contents, or
export-forward names in another DLL.
