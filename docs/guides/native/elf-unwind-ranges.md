# ELF unwind function ranges

`inspect_elf_unwind_ranges` / `inspect-elf-unwind-ranges` reads `.eh_frame`
and `.eh_frame_hdr` from one selected local ELF32/ELF64 image and lists the
function ranges those tables name. It reads the file without executing it and
does not require a disassembler.

```bash
rea inspect-elf-unwind-ranges /absolute/path/to/program --json
```

The CLI resolves relative paths against the caller's working directory. MCP
requires an absolute filesystem path and preserves that exact selection:

```json
{
  "name": "inspect_elf_unwind_ranges",
  "arguments": { "path": "/artifacts/program" }
}
```

Pass `--offset` and `--limit` (MCP `offset` and `limit`) to page the ranges.
The default page starts at 0 and returns at most 64 ranges, as
`inspect_pe_unwind_ranges` does.

## Observations

The inline Evidence result contains the artifact path, SHA-256, and byte
length, plus ELF class, byte order, machine, and object type.

`eh_frame.status` is `present`, `absent`, `incomplete`, or `unknown`. A
present table names its source: `section` when section headers name
`.eh_frame`. If the section is unavailable by name, REA can follow a usable
`.eh_frame_hdr` pointer to the bytes in a load segment. That path reports
`program`. REA reads the header from its named section or from
`PT_GNU_EH_FRAME`. `location` is the file range that was examined. A `.eh_frame` section that is `SHT_NOBITS` or lies outside the file
is `incomplete` with a null `location`. One that runs past the end of the
file is `incomplete`, `location` is clamped to its in-file bytes, and the
records in those bytes are still decoded. Only the first `.eh_frame` and
`.eh_frame_hdr` section is decoded, and only the first `PT_GNU_EH_FRAME`
program header. A duplicate section, or a duplicate `PT_GNU_EH_FRAME` when no
`.eh_frame_hdr` section supplies the header, keeps `coverage.status` at
`partial`.

`eh_frame_hdr` reports version, the three pointer encodings, the `.eh_frame`
pointer, the declared FDE count, and how many binary-search table entries
were decoded. A header section that is `SHT_NOBITS` or extends past the end of
the file is `incomplete` with a null `location` and is not decoded.
`coverage.eh_frame_hdr_agreement` is `agree` when the table has exactly one
row per decoded FDE, the sorted starts match including repeats, and each row
points at a distinct FDE with that start. It is `disagree` otherwise, and
`unavailable` when the header is absent, unknown, or incomplete. Disagreement
is a limitation. The decoded FDEs stay in the result. Check agreement even
when `coverage.status` is `complete`. A fully decoded table can still disagree
with the FDEs.

For example, suppose two CIEs and two FDEs have a three-row search table
with a duplicate row. With `--limit 1 --max-ranges 2`, the first page reports
`page.total: 2`, but only two table rows were read and agreement is
`unavailable`. Paging to the second range leaves that cap in place. Rerun
with `--limit 1 --max-ranges 3` to compare all three rows. Coverage can now
be `complete` while `coverage.eh_frame_hdr_agreement` is `disagree`.

The search table is read for at most `max_ranges` rows, and for no more rows
than the header bytes can hold. When the declared FDE count is larger than
either bound, the header
is `incomplete`, `table_entries` counts only the rows read, the comparison is
`unavailable`, and a limitation names the cap. A declared count that does not fit
in 32 bits is not decoded: `fde_count` is null, the header is `incomplete`,
and the decoded FDEs stay in the result. A header whose FDE count encoding is
`DW_EH_PE_omit` (`0xff`), as GNU ld writes when it cannot build the search
table, is `present` with a null `fde_count`, no table rows, and comparison
`unavailable`; it does not make coverage partial. A header that declares
an FDE count but writes `DW_EH_PE_omit` as its table encoding is `present`
with that count, no table rows, and comparison `unavailable`, and also keeps
coverage complete. A non-zero FDE count under an indirect encoding is the
address of a slot that is not followed, so `fde_count` is null, the header is
`incomplete`, and the table is not read.

When section headers name both `.eh_frame_hdr` and `PT_GNU_EH_FRAME`, the
section is decoded. A limitation names the segment as ignored only when it
declares different bytes than the section. When no `.eh_frame_hdr` section is
named, the header is read from `PT_GNU_EH_FRAME` even if a `.eh_frame`
section is present.

A record whose length word is `0xffffffff` uses the 64-bit extended length
that follows it. In `.eh_frame` the CIE ID and CIE pointer after that length
stay 4 bytes wide.

LEB128 operands retain their signed or unsigned 64-bit value, including valid
ten-byte sign padding. An overflowing or unterminated operand is not wrapped
into a function address: its affected record is omitted, coverage is partial,
and other decodable records remain available. A negative FDE range is likewise
omitted rather than interpreted as a positive size.

`DW_EH_PE_datarel` fields in `.eh_frame_hdr` are relative to the header
address. In `.eh_frame` they are relative to the GOT: `DT_PLTGOT` when the
dynamic table names it, otherwise the `.got.plt` or `.got` section address.
A limitation names the base that was used. When no GOT base is declared,
those values are unresolved: the affected record is not reported and
`coverage.status` is `partial`. The dynamic table names a base only when its
rows are read through `DT_NULL` within the first 4096 entries and every
nonzero `DT_PLTGOT` names the same address. Rows after `DT_NULL` are ignored.
A table whose bytes lie outside the file, that disagrees, or that is not read
through `DT_NULL` leaves the base unresolved; the sections are not used in
its place.

`debug_frame.status` is `present`, `absent`, `incomplete`, or `unknown`. It
is `unknown` when the image has no section headers or unreadable section
names. It is `incomplete`, with a null `location` and `coverage.status` at
`partial`, when the section is `SHT_NOBITS` or its bytes are not all in
the file. The `.eh_frame` results stay in the report. This command does not
decode `.debug_frame`.

`cies` lists the CIEs that the returned page's ranges name, in index order,
so its length never exceeds the page size. Each `cie_index` in `ranges`
matches the `index` of one entry in `cies`. `coverage.total_cies` counts every
decoded CIE, including CIEs no FDE on this page uses. Each CIE reports
version 1 or 3, augmentation, code and data alignment,
return-address register, pointer encoding, LSDA encoding, personality address
when the augmentation carries one, signal-frame and B-key flags, and the byte
length of the CFA program. CFA instructions are counted and not evaluated.
A CIE whose augmentation has a letter other than `z`, `L`, `P`, `R`, `S`,
`B`, or `G` is not decoded: the encodings of later letters cannot be trusted,
so its FDEs are not decoded either. A limitation counts those FDEs and coverage is
`partial`.

Use `cie_index` as a key when joining a range to its CIE. Array positions
start at zero on each page, while CIE indices carry over between pages.
For example, inspect a file with two ranges that use different CIEs.

```sh
rea inspect-elf-unwind-ranges program --offset 0 --limit 1 --json
rea inspect-elf-unwind-ranges program --offset 1 --limit 1 --json
```

If the first range references CIE 0 and the second references CIE 1,
the second result has `ranges[0].cie_index: 1` and `cies[0].index: 1`.
There is no `cies[1]` on that page. In a script, look up the row with
`cies.find(cie => cie.index === range.cie_index)` before reading its
augmentation or return-address register.

`ranges` is one page of FDEs. Each range has `start`, `end`, decimal `size`,
the containing `SHF_ALLOC` section, an exact symbol name when a symbol starts
at that address, the CIE index, LSDA, and personality. A function symbol is
preferred, then an `STT_GNU_IFUNC` symbol, then an untyped one. An IFUNC name
is the resolver that starts at that address, not the implementation it
selects at run time, and a limitation says so. On 32-bit ARM, bit 0 of a
function or IFUNC symbol value marks Thumb code and is cleared before the
match. Symbol names, section names,
and augmentation strings are target-derived and untrusted. Indirect EH
pointers are not dereferenced. An FDE whose initial location is indirect names
a pointer slot, not its function, so it is not reported as a range; a
limitation counts those FDEs and coverage is `partial`. An indirect
`eh_frame_ptr` does not locate `.eh_frame`, and the header is `incomplete`.
A search table with an indirect encoding is not read: the header is
`incomplete`, the comparison is `unavailable`, and the table does not bound a
header-located `.eh_frame`.

An encoded pointer whose stored value is zero is a null pointer, as libgcc
reads it: no PC-relative, text, data, or function base is added and an
indirect pointer is not followed. A resolved address, and an FDE `end`,
wraps at the ELF address width (32 or 64 bits), as libgcc's pointer
arithmetic does. A zero LSDA pointer is reported as a null
`lsda`, even when the CIE declares an LSDA encoding. An FDE whose initial
location is zero marks a function the linker discarded. It is not reported
as a range, `examined_records` still counts it, and a limitation counts how
many were skipped. Relocations are not applied, so an initial location in a
relocatable object is unrelocated and names no function: it holds zero on
`SHT_RELA` targets such as x86-64, and the implicit addend on `SHT_REL`
targets such as i386. None of those FDEs is reported as a range;
`examined_records` counts them, a separate limitation counts how many were
skipped, and `coverage.status` is `partial`.

`page` reports `offset`, `limit`, `returned`, `total`, and `next_offset`.
`next_offset` is null when the page reaches the end of the decoded list.
`coverage` counts every decoded range, every decoded CIE, how many ranges
match a symbol, and how many do not. `examined_records` counts CIE and FDE records visited, including
records that could not be decoded.

Use `page.total` when counting ranges. Subtracting `total_cies` from
`examined_records` can overcount even with `complete` coverage. For
example, take a table with two CIEs, two ordinary FDEs and a search
header matching those two ranges.

| Additional FDE                               | `examined_records` | `page.total` | `coverage.status` |
| -------------------------------------------- | ------------------ | ------------ | ----------------- |
| None                                         | 4                  | 2            | `complete`        |
| One discarded FDE with initial location zero | 5                  | 2            | `complete`        |

Both reports can have `eh_frame_hdr_agreement: "agree"`. The extra
record contributes no range. Check the discarded FDE count in
`limitations` before treating the difference as a missing page.

A missing `.eh_frame` section and a missing `PT_GNU_EH_FRAME` segment are
observed absence of those declarations. That absence is not proof the image
has no functions. Program headers come from the shared ELF section
directory, which rejects an image whose program-header table cannot be read,
so a missing `PT_GNU_EH_FRAME` is always observed absence. When section
headers are missing too, section names are unknown, so a missing header is
`unknown` rather than `absent`.

A `.eh_frame` located only through the `.eh_frame_hdr` `eh_frame_ptr` has no
section size, so it is read up to the end of its `PT_LOAD` segment. Other
data, such as `.gcc_except_table`, can follow it there. When the search table
was decoded, the scan stops after the last FDE the table names, as libgcc's
`PT_GNU_EH_FRAME` lookup only binary-searches that table. Later bytes are not
decoded and a limitation says so. Without a usable table, the scan stops at
the first record that fails to decode, as libgcc's linear FDE search does,
and `coverage.status` is `partial`. A CIE with an unrecognized
augmentation letter, or an FDE that uses one, also stops that scan. Reaching the end of the segment with
no terminator also keeps coverage `partial`, because the table's extent is
then unknown.

Addresses map to file offsets through `SHF_ALLOC` sections, then `PT_LOAD`
segments. A section without `SHF_ALLOC`, such as `.comment` or `.debug_*`,
is not loaded, so its `sh_addr` is never used for translation and it is never
reported as the section containing a range. A record that ends past the table, or non-zero bytes after
the terminator, keeps `coverage.status` at `partial`. Relocatable objects
stay partial because relocations are not applied.

## Limits and failures

The selected file is limited to 64 MiB by default (512 MiB maximum).
`max_ranges` defaults to 8192 and caps at 65536. That ceiling applies
separately to CIE records and to FDEs. Exceeding either budget fails without
partial success. One page returns at most 4096 ranges. Symbol lookup reads
every entry of `.symtab` and `.dynsym`. Together they can name no more
entries than the file holds, its size divided by the symbol entry size.
Tables that overlap and declare more stop the lookup at that count, with a
limitation, and keep `coverage.status` at `partial`. Only symbols at decoded FDE
starts are kept, and a name is decoded only for a returned range. The names
on one page share `max_text_bytes` (16 MiB by default, 256 MiB maximum); a
page that exceeds it fails without partial success with `details.limit` naming
`max_text_bytes` (omitting `required_value`, because decoding stops at the
first excess), and you can pass a higher `max_text_bytes`, request a smaller
`limit`, or page with `offset`. `max_ranges` and `max_file_bytes` do not raise
it.

Compressed symbol or name tables and symbol-table links that do not name a
file-backed `SHT_STRTAB` section leave symbol names unknown and coverage
partial; decoded FDE ranges remain available.

A compressed dynamic section cannot supply `DT_PLTGOT`. Without another
observed GOT base, affected data-relative unwind pointers remain unresolved.

Malformed ELF headers fail without partial success. This workflow does not
execute the image, evaluate CFA programs, or follow indirect pointers.
