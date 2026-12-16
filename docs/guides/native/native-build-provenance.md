# Native build provenance

Use `inspect_native_build_provenance` to see which toolchains, target
attributes, and library versions built an explicit local ELF, PE, or thin
Mach-O file. The usual reason is planning a reference build: naming the
functions of a statically linked library in a stripped image works only when
the reference library is built with the same compiler, target, and version as
the image. No disassembler or target execution is required.

```sh
rea inspect-native-build-provenance /absolute/path/to/program --json
rea inspect-native-build-provenance /absolute/path/to/program --max-file-bytes 1048576 --json
```

MCP accepts `{ "path": "/absolute/path/to/program" }`. CLI paths may be relative
to the current directory; MCP paths must be absolute.

## Sources

Every report lists the same six sources, in order, each with a `status` of
`read`, `absent`, `malformed`, `not_applicable`, or `not_examined` and an
optional `note`:

| Source                | What is read                                                                                                                                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `elf_comment`         | NUL-separated strings of the ELF `.comment` section: `GCC: (<vendor>) <version>`, `clang version`, `rustc version`, `Linker: LLD`, GNU gold. Other strings are kept as `unclassified toolchain ident`.                                                                                      |
| `arm_attributes`      | File-scope `aeabi` build attributes of a 32-bit Arm ELF (`.ARM.attributes`): CPU name and architecture, Arm/Thumb ISA use, FP and Advanced SIMD architecture, float argument ABI (`Tag_ABI_VFP_args`), optimization goals when the compiler records them, and the remaining tags by number. |
| `pe_linker_version`   | `MajorLinkerVersion`/`MinorLinkerVersion` of the PE optional header. Any linker may set it.                                                                                                                                                                                                 |
| `pe_rich_header`      | The XOR-decoded Rich header between the DOS stub and the PE header: one row per record with raw `product_id`, `build`, and object `count`.                                                                                                                                                  |
| `macho_build_version` | `LC_BUILD_VERSION` platform, minimum OS, SDK, and tool versions (clang, swift, ld, lld), and `LC_VERSION_MIN_*`.                                                                                                                                                                            |
| `version_strings`     | A file-wide scan for a fixed catalog of version texts.                                                                                                                                                                                                                                      |

The version-string catalog holds formats that the projects compile into their
own code: GCC, Clang, and rustc identification strings outside `.comment`
(MinGW PE images carry them in `.rdata`), zlib's deflate/inflate copyright,
OpenSSL `OPENSSL_VERSION_TEXT`, LibreSSL, Mbed TLS, the Qt 5/6 build
description (`Qt <version> (<arch> ... build; by <compiler>)`), the Qt for
Embedded Linux message text, Qt's `qt_prfxpath=` install prefix, libpng,
the IJG libjpeg copyright, `libcurl/<version>`, the SQLite source id, Lua,
Expat, FFmpeg `Lavc`/`Lavf`/`Lavu` idents, and the glibc banner.

## Findings

Each finding has `kind` (`compiler`, `linker`, `target_attribute`,
`toolchain_record`, or `library`), `source`, `name`, `version`, the observed
`value`, a fixed-table `meaning` for numeric attributes, `confidence`, `basis`,
the first file `location`, and how many times the same value `occurrences`
in that source. Identical values are counted, not repeated.

Findings are returned in source order, one page at a time: `offset` (default 0) and `limit` (default 512, at most 4096) select the page, and `coverage`
reports `total_findings`, `returned_findings`, the page bounds, and `status`. Coverage is also partial when an applicable source is malformed or not examined; findings from other sources remain available.
Request the next page with `offset` set to the previous `offset` plus
`returned_findings` until it reaches `total_findings`.

`confidence` is `observed` when the row reports a field or string that is
present. Library rows are `derived`: embedded text suggests the library is
linked, but the text may be copied as data, patched, or belong to an unused
object. A missing string never establishes that a toolchain or library was not
used, and an image may combine objects from several compilers or prebuilt
libraries.

The report does not infer the optimization level, preprocessor configuration,
or library build options. Rich header product ids are not mapped to tool
releases, and the Rich header checksum is not validated. Only structurally valid Rich headers are decoded; an invalid later marker does not hide an earlier valid header.

SQLite source IDs require an explicit `SQLITE_SOURCE_ID` label. A bare timestamp and hexadecimal revision can belong to another project, so it is not attributed to SQLite. See the [SQLite source-ID definition](https://www.sqlite.org/c3ref/c_source_id.html).

## Limits

The default read budget is 64 MiB. The maximum for `max_file_bytes` is the runtime's
string capacity (536,870,888 bytes with the pinned Node.js version), because the
catalog scanner converts the admitted file to Latin-1 text. `max_structure_bytes` bounds
the ELF section directory and Mach-O load commands (default 16 MiB).

The per-call `max_findings` allowance defaults to 16,384 distinct findings.
Findings past that allowance, repeats included, are counted in `omitted_findings`, and
coverage is partial. Raise `max_findings` (CLI: `--max-findings`), rerun the inspection,
then use `offset` and `limit` to page through the retained result. The report
records the effective allowance. Raising it retains more rows in memory; increase it gradually for large images. Paging alone does not recover unretained findings.

Values and versions longer than 256 characters are cut, ending in "…";
findings are still told apart by their full text. A changed file is refused.
A malformed container header returns no partial report. A malformed attribute
section or load command marks only that source malformed and keeps the other
findings. Universal Mach-O files are unsupported; select a thin slice first.
The image is never executed.
