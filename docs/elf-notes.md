# ELF note tables

`inspect_elf_notes` / `inspect-elf-notes` answers whether one selected local
ELF32/ELF64 image declares `PT_NOTE` program headers or `SHT_NOTE` sections,
which note owners and types those tables store, and which supported fields
those notes carry. It reads the file without executing it and
does not require a disassembler, debug package, or package catalog.

```bash
rea inspect-elf-notes /absolute/path/to/program --json
```

The CLI resolves relative paths against the caller's working directory. MCP
requires an absolute filesystem path and preserves that exact selection:

```json
{
  "name": "inspect_elf_notes",
  "arguments": { "path": "/artifacts/program" }
}
```

## Observations

The inline Evidence result contains the artifact path, SHA-256, and byte length.
`tables` lists each declared note program header or section, including the
section name when a string table is present. Zlib- and Zstandard-compressed
section-name tables are decompressed within the selected file-size budget. An unsupported
compression type leaves section names unknown and adds a limitation; note bytes
remain independently examined. Each `entries[]` item reports owner, type,
descriptor SHA-256, and a hex preview for descriptors of 64 bytes or less.

A section name also stays null when its offset is outside the declared string
table or its bytes lack a NUL terminator. A limitation explains that missing
name. Note coverage remains complete when all declared note tables and entries
were examined; an unavailable section name does not erase those note facts.

GNU decoding requires the four declared owner bytes `47 4e 55 00`, including
the terminator. For those notes, `gnu.build_id_hex`, `gnu.abi_tag`, or
`gnu.gold_version` are filled when the descriptor matches that type.
An owner that only displays as `GNU` retains its raw bytes and descriptor,
with an unknown type name and null `gnu` when its declared bytes differ.

For a GNU build ID, check `gnu.build_id_hex` even when `descriptor.hex`
is `null`. The 64-byte preview threshold applies to the generic descriptor
field. For example, run `rea inspect-elf-notes ./program --json` on a
file containing one GNU build ID note.

| `descsz` | `descriptor.hex` | `gnu.build_id_hex` |
| -------- | ---------------- | ------------------ |
| 64       | 128 hex digits   | 128 hex digits     |
| 65       | `null`           | 130 hex digits     |

Both cases can report complete coverage. To check the longer ID against
the original bytes, read exactly 65 bytes from `descriptor.location.offset`
and exclude any alignment padding.

For Linux `CORE` notes, `core.prpsinfo`, `core.file`, `core.siginfo`, or
`core.auxv` are decoded for process arguments and status (`NT_PRPSINFO`), mapped
file memory regions and paths (`NT_FILE`), fault signal and code (`NT_SIGINFO`), and
auxiliary vectors (`NT_AUXV`) across 32-bit and 64-bit images. Other owners or unparsed
notes keep `core` null. `NT_FILE` and `NT_AUXV` words follow the ELF class and
byte order. Addresses and word values retain their unsigned hexadecimal form.

For ELF32 `NT_PRPSINFO`, REA uses the declared Linux machine ABI to select the
UID/GID width and requires the corresponding descriptor length. If either fact
is insufficient to establish a layout, the note keeps its raw range and hash
and leaves `core` null.

Each `NT_FILE` mapping must end above its start address. If any range is
empty or reversed, or nonzero bytes follow the declared filenames, REA
retains the raw note evidence and leaves `core` null.

Linux `CORE` decoding requires System V/unspecified (0) or GNU/Linux (3)
OSABI with ABI version zero. An unspecified OSABI alone does not establish
Linux origin. An explicitly different OSABI or ABI version leaves `core` null
and its Linux-specific `type_name` unknown, with a limitation explaining the
profile. Owner/type numbers, descriptor ranges and hashes, GNU-owned notes,
and complete table-examination coverage remain available.

For Android `NT_ANDROID_TYPE_IDENT` (`.note.android.ident`, owner `Android`,
type `1`) notes, `android.android_api` is decoded from both legacy 4-byte
descriptors (where `ndk_version` and `ndk_build_number` remain null) and modern
132-byte or extended NDK descriptors, which also populate `android.ndk_version`
and `ndk_build_number` when their 64-byte slots hold NUL-padded
printable ASCII. An incomplete Android layout or invalid slot text leaves
`android` null. The raw descriptor still has a range and digest. The
64-byte preview limit applies even when the decoder cannot read the
Android fields. Other owners keep `android` null.

For example, run `rea inspect-elf-notes libtarget.so --json` on a
little-endian image with one Android identification note. Compare an
API 24 legacy descriptor with a modern descriptor for the same API and
a copy missing its final padding byte inside the second NDK slot.

| `descsz` | `descriptor.hex` | `android`                            |
| -------- | ---------------- | ------------------------------------ |
| 4        | `"18000000"`     | API 24 with both NDK fields null     |
| 131      | `null`           | `null`                               |
| 132      | `null`           | API 24 with both NDK strings decoded |

All three notes can have complete table coverage. The 131-byte case
has a complete ELF note with a short Android descriptor. Check
`descriptor.location` to inspect the original bytes.

Freedesktop `FDO` notes can declare
[package metadata](https://uapi-group.org/specifications/specs/package_metadata_for_executable_files/)
(`.note.package`, type `0xcafe1a7e`) and
[dlopen metadata](https://uapi-group.org/specifications/specs/elf_dlopen_metadata/)
(`.note.dlopen`, type `0x407c0c0a`). Package metadata is a JSON object and
dlopen metadata is an array of JSON objects. `fdo.metadata` holds the producer’s
declaration with unknown fields preserved. The tool does not verify installed
packages, libraries, or loader behavior.

The decoder requires a NUL-terminated UTF-8 payload with only NUL padding,
unique object keys, and JSON numbers it can represent exactly. An invalid
or over-budget descriptor keeps its raw range and digest, leaves
`fdo.metadata` null, and reports the reason in `fdo.issue`. Other note types
keep `fdo` null. Table coverage describes the notes examined and includes
entries whose FDO metadata could not be decoded.

`PT_NOTE` and `SHT_NOTE` are examined independently. The same file range may
appear twice when both tables declare it. Both entries count toward
`--max-entries`. For example, suppose both tables point to a single
four-byte-aligned GNU build ID note at file offset 312. Its 12-byte header
and four-byte `GNU\0` owner precede a 20-byte build ID.

An entry limit of one produces `resource_constraint`. Allow two entries
and compare the results with the
[ELF debug file inspection](guides/native/elf-debug-link.md):

```sh
rea inspect-elf-notes ./program --max-entries 2 --json
rea inspect-elf-debug-link ./program --json
```

In both entries, `location` covers the full 36-byte note at offset 312.
`descriptor.location` covers only the 20-byte build ID at offset 328.
The entries differ in `table_kind` (`program` and `section`). The debug
file report lists both sources in `build_id.sources` but only one
identifier in `build_id.ids`.

When two FDO entries have matching `descriptor.sha256` values but only one
has decoded metadata, compare `descriptor.location` and `fdo.issue`.
For example, a package note with a 33,000-character ASCII `name` shared by
`PT_NOTE` and `SHT_NOTE` is decoded once. The second entry exceeds the
64 KiB projected JSON allowance. Two copies of the same note at different
file offsets instead exhaust the 64 KiB descriptor decode allowance on the
second copy. Both cases can have `complete` table coverage.

A missing table list is observed absence of those declarations. It is not proof
the image never carried notes in another container or overlay.

## Limits and failures

The selected file is limited to 64 MiB by default (512 MiB maximum). At most
128 note entries are examined by default across every table (256 maximum), which
admits distribution glibc builds and their SystemTap probe notes. Retained note
names, section names, GNU descriptor text, core dump string representations, and Android ident strings share a scan budget based on
the source bytes plus any decoded section-name table, capped at
`max_file_bytes`. The raw source and decoded table must also fit together
within that ceiling. If admission fails, the error reports the required
`max_file_bytes`; raising it can admit the decoded table up to the operation's
512 MiB maximum. Once admitted, raising that setting does not increase the
scan budget for the same source and decoded names. Repeated table ranges count again. Each descriptor range is hashed once,
and each GNU version's trailing NUL run is scanned once; neither walk may
exceed that byte ceiling. Malformed ELF headers, truncated header
tables, declared note tables that extend past the file, and truncated
note entries are malformed-target refusals without partial success. A file
shorter than the four-byte magic that matches it as far as it goes, or an ELF
file that ends before its 16-byte identification or its 52-byte (ELF32) or
64-byte (ELF64) header, is `truncated` at `offset: 0` with `field`
`identification` or `header` and the available and required byte counts. A
shorter file that differs from the magic is `unrecognized`. ELF extended program counts
(`PN_XNUM`), section counts (`e_shnum` equal to zero with a nonzero section-table
offset), and section-name indices (`SHN_XINDEX`) are resolved from inactive
section zero. Their complete declared tables must fit inside the selected image;
invalid escape values and a direct section count of `0xff00` or greater in
`e_shnum` are malformed. Header tables are traversed in 64 KiB batches with
cancellation checkpoints between batches; section references retain their
original table indices. After identifying compressed spans, note section
headers are revisited in bounded batches so processing empty note tables also
allows cancellation without retaining a second full collection of section facts.
Compressed section-name tables require zero or a power of two for
the decoded alignment. A zlib stream must consume its full declared payload.

FDO decoding separately admits up to 64 KiB of distinct recognized descriptor
bytes and up to 64 KiB of projected metadata JSON per report. A repeated
descriptor consumes projected bytes for each entry that includes it. Metadata
that would exceed the Evidence JSON nesting allowance is also left undecoded.

Zstandard section-name tables also use a 128 MiB decoder window limit and the
shared [`zstd.max_frames` work limit](reference/limits-and-recovery.md#runtime-settings-through-mcp).

`SHF_COMPRESSED` note sections return `unsupported_target` before their payload
is interpreted or decompressed. Their compression header is storage metadata,
not a note header. The current result requires physical file offsets for each
note and descriptor, which decoded compressed notes cannot provide. This refusal
does not label compressed note storage as malformed or allocate its declared
decoded size. Compressed section-name tables remain supported within the limits
above. Inspect a separately decompressed copy when these notes are needed,
retaining the original artifact for provenance.

This workflow does not execute the image or verify GNU build-id uniqueness
against package catalogs.
