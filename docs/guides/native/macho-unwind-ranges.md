# Mach-O compact unwind function ranges

Use `inspect_macho_unwind_ranges` to read the compact unwind table
(`__TEXT,__unwind_info`) of one thin Mach-O, or of one slice of a universal
file. The table lists where functions start, how to unwind each one, and which
ones carry exception-handling data. It survives `strip`. The reader does not
disassemble and does not execute the image.

```sh
rea inspect-macho-unwind-ranges /absolute/path/to/program --json
rea inspect-macho-unwind-ranges /absolute/path/to/program --architecture arm64 --kind lsda --json
```

MCP accepts `{ "path": "/absolute/path/to/program" }`. A universal file also
needs `architecture`, with the same selection rules as
[`inspect_macho_function_starts`](macho-function-starts.md). CLI paths may be
relative to the current directory; MCP paths must be absolute.

## What it reports

- `unwind_info` gives the section's address, size, container `file_offset`,
  version, and the section offset and count of its common encodings,
  personalities and first-level index. `status` is one of:
  - `present`: the table was decoded.
  - `absent`: the image declares no such section.
  - `unsupported_architecture`: the image has the section, but only x86_64 and
    arm64 (including arm64e) encodings are decoded. `i386`, `arm64_32` and
    32-bit ARM images report this status with partial coverage.
  - `no_file_bytes`: the section is declared without file bytes, as in a dSYM
    companion file. Inspect the linked image instead.
- Each entry in `functions` has:
  - `function_offset`, relative to the image base, and `address`, the VM
    address. `image_base` is the `vmaddr` of the first `__TEXT` segment.
  - `derived_length`. The table stores no lengths, so REA measures to the next
    entry of the same page, or to the next first-level offset for the page's
    last entry.
  - `encoding`, the raw 32-bit value, and its `mode`:

    | Architecture | Modes                                                        |
    | ------------ | ------------------------------------------------------------ |
    | x86_64       | `rbp_frame`, `stack_immediate`, `stack_indirect` and `dwarf` |
    | arm64        | `frameless`, `frame` and `dwarf`                             |

    `none` means the entry records no unwind information. `unknown` is any other
    value, and the raw encoding is kept.

  - `function_start`, which is false when the encoding is marked as not a
    function start.
  - `personality`, with the 1-based `index` from the encoding and the image
    offset of the pointer to the personality routine. The pointer is not
    dereferenced.
  - `has_lsda`, the encoding's flag, and `lsda_offset`, the image offset of the
    language-specific data area recorded for that function.
  - `dwarf_fde_offset`, for `dwarf` entries only. It is an offset into
    `__TEXT,__eh_frame`, whose address and size are in `eh_frame`.
    `__eh_frame` itself is not decoded.

- `coverage` counts every entry whatever page you select.

Saved registers and stack sizes stay in the raw encoding.

## Select and page entries

`kind` chooses the entries that `offset` and `limit` page through:

- `functions` (default) returns every function entry.
- `dwarf` returns the entries that fall back to DWARF unwinding.
- `lsda` returns the entries with an LSDA. In C++, Objective-C and Swift code
  these are the functions with `catch` blocks or cleanup to run.
- `issues` returns the entries with at least one issue.
- `pages` returns the first-level index in `pages`, one row per second-level
  page and a last row of kind `sentinel`, which only marks where the table
  ends. This selection also fills `unwind_info.common_encodings.values`.

`limit` defaults to 64 and allows up to 4,096. `limit: 0` returns counts only,
and its `next_offset` repeats the offset you supplied, so switch to a positive
limit before following it. A page row's `first_function_index` is the `offset`
of its first function under `kind: "functions"`.

## Reading the result

Compare a provider's procedure addresses with `functions[].address`. To find
code that the unwind table does not describe, compare the ranges with the starts
from [`inspect_macho_function_starts`](macho-function-starts.md).

A range is not proof of a single function. The linker merges neighbours that
unwind the same way, so one entry can cover several functions. For example,
a small arm64 program built with `clang -O2` can list one `frameless` entry for
a run of leaf functions. A missing entry is not proof that no function starts
there.

A `dwarf` entry can have an `lsda_offset` while `has_lsda` is false. The linker
records the LSDA in the index and leaves the flag clear, because the unwinder
takes that fact from `__eh_frame`. This is not reported as an issue.

## Issues

Entries that disagree with the table stay in the result and make
`coverage.status` `partial`. An entry in `functions` can report:

| Issue                    | Meaning                                                             |
| ------------------------ | ------------------------------------------------------------------- |
| `unsorted`               | The entry starts before the previous one.                           |
| `empty_range`            | The next entry starts at the same offset.                           |
| `end_before_start`       | The next entry starts earlier, so `derived_length` is null.         |
| `outside_page`           | The entry is outside the range its first-level entry covers.        |
| `out_of_text`            | The address is outside every executable segment.                    |
| `encoding_unresolved`    | The compressed entry names an encoding that does not exist.         |
| `mode_unknown`           | The mode is not defined for the architecture.                       |
| `personality_unresolved` | The personality index is past the personality array.                |
| `lsda_missing`           | The encoding claims an LSDA, but the index has none.                |
| `lsda_unflagged`         | The index has an LSDA that a compact encoding does not claim.       |
| `fde_outside_eh_frame`   | The DWARF offset is past `__eh_frame`, or there is no such section. |

An entry in `pages` can report:

| Issue               | Meaning                                                             |
| ------------------- | ------------------------------------------------------------------- |
| `out_of_order`      | Its function offset is not above the previous entry's.              |
| `missing_page`      | It names no second-level page.                                      |
| `unknown_kind`      | The page is neither regular (2) nor compressed (3); see `raw_kind`. |
| `overlaps`          | The page shares bytes with another page or with the header arrays.  |
| `arrays_overlap`    | The page's own header, entries and encodings share bytes.           |
| `sentinel_has_page` | The sentinel names a second-level page, which is not read.          |

`coverage` also counts LSDA entries that match no function or are out of order,
header arrays that overlap, repeated `__unwind_info` sections (the first is
decoded), and an image base that is missing or differs from where the
`mach_header` is mapped.

## Failures

The call fails without partial ranges when the table's structure cannot be
trusted. Check `details.failure_kind`:

- `unrecognized`: the file is not Mach-O.
- `truncated`: the section extends past the image, or is shorter than its
  28-byte header.
- `malformed`: an array, second-level page or LSDA range leaves the section, or
  the first-level index has no sentinel.
- `unsupported`: the section's version is not 1, or the section lies in an
  encrypted range, as in an App Store binary that has not been decrypted.

`architecture` on a thin image is refused, and so is a universal file without
`architecture`.

`max_entries` (default 2,097,152, at most 16,777,216; CLI `--max-entries`)
bounds function, first-level index and LSDA entries together. A larger table is
refused before any entry is decoded, with the exact total in
`details.limit.required_value`. The default
[read allowance](../../reference/limits-and-recovery.md#static-reader-read-allowance)
is 64 MiB (`max_file_bytes`, floor 64 bytes, ceiling 512 MiB), whatever the file
size. The identity pass stops at 4 GiB minus one byte, because section offsets
are 32-bit. `max_structure_bytes` bounds the load-command table read.
