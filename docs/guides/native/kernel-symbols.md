# Kernel kallsyms tables

Use `inspect_kernel_symbols` to find the `kallsyms` symbol-name tables inside an
uncompressed Linux kernel image and list the symbol type letters and names. It
is for a stripped `vmlinux` or a raw `Image` from a firmware dump when you want
function names before loading it into a disassembler.

```sh
rea inspect-kernel-symbols vmlinux --limit 0 --json
rea inspect-kernel-symbols vmlinux --offset 0 --limit 200 --json
```

MCP accepts `{ "path": "/absolute/path/to/vmlinux" }`. CLI paths may be
relative to the current directory; MCP paths must be absolute. The file is only
read.

## What it reports

- `status` is `located` or `not_found`.
- `tables` gives the file offsets of `kallsyms_num_syms` (with its value),
  `kallsyms_names`, `kallsyms_markers`, `kallsyms_token_table` and
  `kallsyms_token_index`.
- `layout` gives the byte order, the alignment the tables were written with and
  the pointer width that implies, each with the evidence for it.
- `symbols` lists each symbol's `type` letter, as in `nm`, and its `name`. Names
  that are not valid UTF-8 have `text: null` and their bytes in `bytes_hex`.

Page with `offset` and `limit`; `coverage.symbols.total` counts every symbol and
`limit: 0` returns the counts alone.

## How it finds the tables

The scan reads the file once looking for the token table, which starts with the
ten digit tokens `0` to `9` stored as themselves. It then requires the 256-entry
token index that follows to equal the offsets of the 256 tokens, which also
fixes the byte order. The markers before the token table must start at zero and
increase, and one `num_syms` and one run of names before them must agree with
every marker. The layout checked is the one `scripts/kallsyms.c` writes in
Linux 5.10, 6.1, 6.6, 6.12 and 7.0.

## What `not_found` and refusals mean

`not_found` is an observation about those bytes. It is not proof that the kernel
has no symbols. Compressed payloads, such as the gzip stream inside a `bzImage`,
are not decompressed here; `inspect_kernel_build_config` reads those payload
formats for the build configuration only. A kernel whose digit tokens are not
the digits themselves is not located.

A token table that validates but whose markers, `num_syms` and names disagree,
or an image with two token tables, fails whole with no partial result. Kernels
before Linux 5.10 wrote pointer-sized markers and are refused the same way.

## What it does not read

The address table (`kallsyms_offsets` with `kallsyms_relative_base`, or the
older `kallsyms_addresses`) is not decoded, so symbols have no addresses. Module
names and `kallsyms_seqs_of_names` are not read. No symbol is validated against
the kernel's `System.map`.
