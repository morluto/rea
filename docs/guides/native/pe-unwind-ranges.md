# PE exception-directory function ranges

Use `inspect_pe_unwind_ranges` to read the x64 or ARM64 exception directory
(`.pdata`) of an explicit local PE32+ image. Each `RUNTIME_FUNCTION` entry is
the compiler's record of a function range that needs unwind data. No disassembler,
Windows host, or target execution is required.

```sh
rea inspect-pe-unwind-ranges /absolute/path/to/application.exe --limit 0 --json
rea inspect-pe-unwind-ranges /absolute/path/to/application.exe --kind chained --json
```

MCP accepts `{ "path": "/absolute/path/to/application.exe" }`. CLI paths may be
relative to the current directory; MCP paths must be absolute.

## What it reports

- `exception_directory` gives data directory 3's RVA, size, file offset and
  section. `status` is `present`, `absent`, or `unsupported_machine`. The x64
  (`IMAGE_FILE_MACHINE_AMD64`) and ARM64 (`IMAGE_FILE_MACHINE_ARM64`) entry
  layouts are decoded. Other machines, including 32-bit Arm, use other `.pdata`
  formats. Images that mix ARM64 and x64 code keep a second table outside this
  directory, which is not read.
- Addresses are RVAs (`address_space: "rva"`). Add `image_base` to compare them
  with provider virtual addresses.
- `coverage` counts every entry whatever page you select: `primary_entries`,
  `chained_entries`, `unknown_entries`, `entries_with_issues`,
  `undefined_flag_entries`, and the directory's `trailing_bytes` after its last
  whole entry (12 bytes on x64, 8 on ARM64). `undefined_flag_entries` counts x64
  `UNWIND_INFO` headers whose flags set bits outside `ehandler`, `uhandler` and
  `chaininfo`; those entries remain classified and keep their known flag names.
  When `unknown_entries`, `trailing_bytes`, or `undefined_flag_entries` is
  nonzero, `coverage.status` is `partial`. Nonzero trailing bytes add a
  limitation noting that the trailing tail was not decoded; a nonzero
  `undefined_flag_entries` count adds a limitation naming the first affected
  entry and the uninterpreted flag bits.
- Each entry has its begin, end and unwind RVAs, the `UNWIND_INFO` version,
  flags (`ehandler`, `uhandler`, `chaininfo`) and code count, and its `kind`:
  - `primary` starts a function.
  - `chained` is a fragment whose unwind data continues another entry. This is
    either `UNW_FLAG_CHAININFO`, whose chained `RUNTIME_FUNCTION` follows the
    code array padded to an even count, or an unwind RVA with its low bit set
    (`RUNTIME_FUNCTION_INDIRECT`). `parent` is the named `RUNTIME_FUNCTION` and
    its table index, and `primary_index` is the entry the chain reaches. Hot and
    cold splitting produces these fragments, and they are not separate
    functions.
  - `unknown` means that the unwind information is not file-backed, declares an
    unknown version, or has a declared code array that leaves the file-backed
    bytes.
- `issues` flags `empty_range`, `unsorted`, `overlaps_previous`,
  `unwind_unmapped`, `unwind_form_unknown` (ARM64), `unwind_version_unknown`, `unwind_codes_unmapped`
  (the declared code array leaves the file-backed bytes), `chain_parent_missing`,
  `chain_parent_mismatch` (an entry begins where the chain names but its end or
  unwind RVA differs) and `chain_cycle`. Flagged entries stay in the table and are not dropped.

Select entries with `kind` (`all`, `primary`, `chained`, `issues`) and page
them with `offset` and `limit`. `limit: 0` returns counts only.

Switch to a positive limit before following `page.next_offset`. On a
nonempty selection, a counts-only request can return the same offset
you supplied. Repeating it with `--limit 0` makes no progress.

For example, suppose two primary ranges overlap and both have readable
unwind information. Inspect the counts, then request the flagged row.

```sh
rea inspect-pe-unwind-ranges application.exe --limit 0 --json
rea inspect-pe-unwind-ranges application.exe --kind issues --limit 1 --json
```

The first page has `total: 2`, `returned: 0` and `next_offset: 0`.
The second has `total: 1` and returns table index 1 with
`overlaps_previous`. Both report `coverage.status: "complete"` and
`coverage.entries_with_issues: 1`. Check the issue count even when
every entry could be classified.

### Check that a chained fragment resolves to a primary entry

Before assigning a fragment to a function, check `primary_index`.
A readable chain can have `kind: "chained"` and `complete` coverage
even when its parent declaration matches no table entry.

For example, suppose table index 0 is the only primary entry. It spans
RVAs `0x1000` to `0x1040` and has unwind RVA `0x2000`. Index 1 is a
fragment whose chain names the same unwind RVA.

| Parent begin and end RVAs in the chain | `parent.index` | `primary_index` | Issue                   |
| -------------------------------------- | -------------- | --------------- | ----------------------- |
| `0x1000` to `0x1040`                   | 0              | 0               | None                    |
| `0x1000` to `0x1041`                   | `null`         | `null`          | `chain_parent_mismatch` |
| `0x1010` to `0x1040`                   | `null`         | `null`          | `chain_parent_missing`  |

All three reports count one chained entry. In the last two, the
`parent` object preserves the declared RVAs. Use `--kind issues` to
review those fragments before grouping provider procedures.

## ARM64 entries

An ARM64 entry holds a begin RVA and one 32-bit word. The low two bits of the
word say what the rest means. REA keeps the word in `arm64.unwind_word` and
reports its meaning in `arm64.form`:

| `form`      | Low bits | What the entry carries                                                                                           |
| ----------- | -------- | ---------------------------------------------------------------------------------------------------------------- |
| `packed`    | 1 or 2   | `reg_f`, `reg_i`, `homes_parameters`, `cr` and `frame_bytes`. There is no unwind record: `unwind_rva` is `null`. |
| `xdata`     | 0        | The `.xdata` record at `unwind_rva`: epilog count, unwind code bytes, and the exception handler if it has one.   |
| `undecoded` | Any      | Only the word. `issues` says why.                                                                                |

`end_rva` is the begin RVA plus the length stored in the word or the record. It
is `null` when that length could not be read.

An entry is `chained` when it is a fragment without a prolog: a packed word with
low bits 2, or a record whose first unwind code is `end_c`. The format does not
name the function that a fragment continues, so `parent` and `primary_index` are
`null`. A `primary` entry starts with a prolog; a compiler can also describe a
later part of a split function that way.

In an `xdata` entry, `epilog_packed: true` means that one epilog is described in
the header and `packed_epilog_code_index` is its first unwind code.
`handler_rva` is the exception handler and `handler_data_rva` is where its
language-specific data starts; that data is not decoded.

The issue `unwind_form_unknown` marks a `.pdata` link record (low bits 3).
REA keeps the raw word and reports `arm64.form` as `undecoded`.
[Microsoft's ARM64 format reference](https://learn.microsoft.com/en-us/cpp/build/arm64-exception-handling#pdata-record-links)

The issue `range_overflow` marks an entry whose length runs past the 32-bit RVA space.
`unwind_version_unknown` marks a record whose version is not 0; its other fields
and `end_rva` are not reported.

## Reading the result

The primary entries are the compiler's non-leaf function starts. Leaf functions
that need no unwind data have no entry, and neither do most jump thunks, so a
missing entry does not prove that no function starts at an address. Unwind
codes are counted, not evaluated. Handler addresses are reported on ARM64 only.

To check a provider's function inventory, compare each procedure's address minus
`image_base` with the primary begin RVAs. Procedures that start at a chained
fragment, inside a primary range, or on padding outside every range are provider
findings that the table does not support.

## Failures

If `inspect-pe-unwind-ranges --json` returns `unsupported_target`, check
`details.failure_kind` before retrying.

- A file cut inside the table so that the declared PE section extends past
  the file returns `truncated` with `details.format` set to `native-binary`.
  Retrieve the complete image.
- A directory with exactly one of its RVA and size set to zero returns
  `malformed`, as does a directory outside the file-backed image bytes.
  Select a well-formed image.

Neither failure returns partial function ranges. A table with more entries
than `max_entries` (default 2,097,152,
at most 16,777,216; CLI `--max-entries`) is refused with `details.limit`, whose
`required_value` is the declared entry count. The default [read allowance](../../reference/limits-and-recovery.md#static-reader-read-allowance) is 64 MiB of reads (`max_file_bytes`, ceiling 512 MiB), whatever the file size.
