# Native toolchain identification

`identify_native_toolchain` / `identify-native-toolchain` reports whether one
local ELF, PE, or Mach-O image was built by Nim, Zig, Haskell (GHC), OCaml, D,
or Fortran. It works on stripped images that carry no DWARF producer. It does not
execute the image and does not need the compiler.

```bash
rea identify-native-toolchain /absolute/path/to/program --json
```

The CLI resolves relative paths against the caller's working directory; MCP requires an
absolute filesystem path. See the shared [caller-selected paths](../../reference/mcp-contracts.md#caller-selected-paths)
contract for the recorded selection:

```json
{
  "name": "identify_native_toolchain",
  "arguments": { "path": "/artifacts/program" }
}
```

A universal Mach-O needs `architecture`, as for
[DWARF compile units](dwarf-units.md). Offsets are always in the original file.

Go and Rust have their own readers: [Go binaries](go-binaries.md) and
[Rust binaries](../../rust-binaries.md). When the image keeps DWARF, its
producer and language attributes come from
[DWARF compile units](dwarf-units.md).

## Observations

The reader searches printable ASCII runs in the image bytes for a fixed list
of markers. Symbol and import/export names are found where they are stored as
strings, such as `.dynstr`, `.strtab`, or Mach-O `__LINKEDIT`; symbol tables
are not decoded. Each observed marker is returned with:

- `id`, `language`, and `description`;
- `kind`: `runtime_symbol`, `mangled_symbol`, `runtime_string`,
  `source_path`, or `version_string`;
- `strength`: `strong` for names and text the runtime defines and other
  toolchains are not known to emit, `weak` for text that only supports a
  strong marker;
- `occurrences`, and up to four `locations` with file `offset`, containing
  `section` (or Mach-O `segment` outside every section), and the matched
  `text`;
- `versions`: every distinct version stated by a version-bearing marker.

Symbol markers match with or without one leading underscore, so Mach-O
`_NimMain` and `__Dmain` count. One string counts as at most one marker per
language, preferring a strong one.

Fortran marker ids name the compiler: `fortran.gfortran_*`, `fortran.intel_*`
(ifort and ifx share one runtime), and `fortran.flang_*` (LLVM Flang). The
verdict names the language only, so read the ids to tell the compilers apart.
A gfortran module name is visible in the matched text of
`fortran.gfortran_module`, such as `__geometry_MOD_circle_area`; the reader
does not demangle it. A `.f` or `.for` source path counts only with a
directory, because short names such as `Ra.f` occur by chance in other
images.

| Toolchain     | Strong markers                                                                                                                                                                                                                                                                                                                                                                                     | Weak markers                                                                                     |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Nim           | `NimMain`, `NimMainModule`, `nimGC_*`, the nil-access `SIGSEGV` message                                                                                                                                                                                                                                                                                                                            | `Error: unhandled exception:` text, `system.nim` / `fatal.nim` / `excpt.nim` / `chcks.nim` paths |
| Zig           | `std.builtin.*` and `start.*` entry symbols, `attempt to unwrap error`, `integer cast truncated bits`, a `zig X.Y.Z` producer                                                                                                                                                                                                                                                                      | other `std.*` symbols, `reached unreachable code`, `attempt to use null value`                   |
| Haskell (GHC) | `hs_init`, `hs_main`, z-encoded `ghczmprim_GHCzi*` / `ghczminternal_GHCzi*` / `base_GHCzi*` symbols, `GHCRTS`, a Glasgow Haskell Compilation System producer                                                                                                                                                                                                                                       | `stg_*` symbols, `+RTS` text                                                                     |
| OCaml         | `caml_main`, `caml_startup`, `caml_start_program`, `camlStdlib*` symbols, `OCAMLRUNPARAM`, the `The OCaml runtime, version` banner                                                                                                                                                                                                                                                                 | other `caml_*` symbols, `Fatal error: exception` text                                            |
| D             | `_d_run_main`, `_Dmain`, D-mangled `core.*` and `std.*` symbols, `--DRT-` options, `core.exception.*Error` names, an LDC, DMD (`Digital Mars D`), or GDC (`GNU D`) producer                                                                                                                                                                                                                        | other D-mangled symbols, druntime/Phobos `.d` source paths                                       |
| Fortran       | gfortran: `_gfortran_*` symbols, `__<module>_MOD_*` names, `libgfortran` library names, `Fortran runtime error:` text, `GFORTRAN_*` variables, `At line N of file` and array-bounds check text. Intel: `for_*` runtime entry points, `libifcore` / `libifport` names, `forrtl:` text. LLVM Flang: `_FortranA*` symbols, `_QQmain`. A `GNU Fortran`, `Intel(R) Fortran` or `flang version` producer | `MAIN__`, Intel `<module>_mp_<name>` and Flang `_QM<module>P<name>` names, Fortran source paths  |

## Verdict

`candidates` counts distinct strong and weak markers per language. A language
is `supported` by two or more distinct markers, at least one strong. The
`verdict` is:

- `identified`, with `confidence` `high` (two or more strong markers) or
  `medium` (one strong and at least one more), when exactly one language is
  supported;
- `unknown` with `unknown_reason` `conflicting_markers` when more than one is
  supported, `insufficient_markers` when markers were seen but none is
  supported, or `no_markers` when none was seen.

`version` is set only when the chosen language's version markers state
exactly one value. GHC and the OCaml native runtime do not store such a
string in ordinary executables, so their version is usually null. gfortran
states its version only in the DWARF producer (`GNU Fortran2008 15.2.0`), so
a version needs debug info or a `.dSYM` DWARF file. The Intel and Flang
producer patterns match wherever such a string is stored.

A marker shows that its text is stored in the image, not that the code using
it runs. A program that links a runtime as a library can carry its markers:
an OpenBLAS library with a gfortran-built LAPACK, for example, is identified
as Fortran.
Missing markers do not establish that the image was built by another
toolchain.

## Coverage and limits

`max_scan_bytes` (default 64 MiB, at most 512 MiB) bounds the total image
bytes searched. Sections that hold no instructions are searched first, then
bytes outside every section (headers and Mach-O `__LINKEDIT`), then
instruction sections. The budget is counted in that order, so it is not a
file-offset window: a small budget can find markers far into the file while
earlier code stays unread. `coverage` reports `examined_bytes`, `image_bytes`,
`strings_examined`, and `strings_truncated` (runs longer than the 4096 bytes
matched). It is `partial`, with a reason, when the budget stopped the search;
a verdict from partial coverage is based on the bytes examined. A string the
search stopped inside, or one longer than 4096 bytes, may end mid-version, so
a producer marker found there keeps no version unless a character that cannot
continue a version, such as a space, follows the number.
`max_version_bytes` (default 64 KiB, at most 16 MiB) bounds the JSON bytes
of the `versions` of all markers together. A compiler states one version, so
only an image with many distinct version strings reaches it: the search then
stops before the string that would pass the limit, keeping every version it
reports. `coverage.stopped_by` names the control that stopped a partial
search, `max_scan_bytes` or `max_version_bytes`. A `max_version_bytes` reason
gives the file offset of the string that would pass the budget; a
`max_scan_bytes` reason gives the examined and image byte counts instead.
Both include a retry with a larger value, or say that the search cannot
finish when the control is already at its maximum.
`max_file_bytes` (default and maximum 512 MiB) refuses a larger file.

UTF-16 text is not searched, and Go and Rust markers are not listed here.
NVIDIA HPC (classic Flang, PGI) and other Fortran compilers have no listed
markers.
