# PDB files

Use `inspect_pdb` to read a Windows program database (`.pdb`) without a
disassembler, a Windows host or a symbol server. It answers two questions:
does this PDB belong to this executable, and which object files and libraries
was the program linked from?

```sh
rea inspect-pdb app.pdb --pe-path app.exe --limit 0 --json
rea inspect-pdb app.pdb --json
rea inspect-pdb app.pdb --view streams --json
```

MCP accepts `{ "path": "/absolute/path/to/app.pdb" }` with an optional
`pe_path`. CLI paths may be relative to the current directory; MCP paths must
be absolute. Both files are only read.

## What it reports

- `identity` is the PDB info stream: format version, signature, age and GUID.
- `pe_match` compares that identity with the image selected as `pe_path`. It is
  `null` when no image was selected.
- `dbi` holds the debug information stream's header: its own age, the
  toolchain version that wrote it, the machine, the incremental-link, stripped
  and conflicting-type flags, and the symbol stream indexes. It is `null` when
  the file has no DBI stream content.
- `modules` lists one row per linked module. `name` is usually an object file,
  `Import:NAME.dll` or `* Linker *`. `object_file` is the library that supplied
  the module, or the object file itself. `symbol_stream` is `null` when the
  module has no debug stream.
- `container` and `streams` describe the MSF container. `--view streams` pages
  each stream's size and block count; a deleted stream has `bytes: null`.

Names are returned as stored. A name that is not valid UTF-8 has `text: null`
and its bytes in `bytes_hex`.

Page either list with `offset` and `limit`. `coverage` counts every module and
stream whatever page you select, and `limit: 0` returns the counts alone.

## Compare a PDB with an image

A linker writes the same GUID and age into the PDB and into the image's CodeView
debug record. `pe_match.status` compares the image's values with `identity`:

| `status`         | Meaning                                                                    |
| ---------------- | -------------------------------------------------------------------------- |
| `match`          | The GUID and the age are equal                                             |
| `mismatch`       | `differences` names what differs: `guid`, `age` or both                    |
| `not_comparable` | `reason` says why: the image has no CodeView record, or one without a GUID |

`pe_match.pdb` and `pe_match.pe.codeview` hold both sides' values. REA reports
the comparison and does not predict what a debugger will accept.

Read `differences` before rejecting a PDB. Equal GUIDs with different ages can
mean that a tool updated the PDB after linking. In that case compare
`pe_match.pdb.dbi_age`, the age in the DBI stream, with the image's age. For
example, this pair has equal GUIDs:

| `pdb.age` | `pdb.dbi_age` | `pe.codeview.age` | Result                             |
| --------- | ------------- | ----------------- | ---------------------------------- |
| 1         | 1             | 1                 | `match`                            |
| 4         | 1             | 1                 | `mismatch`, `differences: ["age"]` |

`not_comparable` is not a mismatch. An `NB10` record, which older linkers wrote,
has no GUID (`codeview_without_guid`). An image without a CodeView record names
no PDB at all (`codeview_absent`).

## What is not read

`coverage.not_read` lists content that REA found or knows of but did not decode:
public and global symbols, types, IDs, per-module symbols, line information,
section contributions, frame data and named streams. Where one stream holds the
content, the entry gives its index and size. Treat it as unknown, not as empty.
To use the symbols and types, open the image in Ghidra with its PDB.

## Failures

`inspect-pdb --json` returns `unsupported_target` for a file it cannot read.
Check `details.failure_kind`:

- `unrecognized`: the file is not an MSF 7.00 PDB.
- `unsupported`: an MSF 2.00 file, a Portable PDB (the .NET format), a
  container with blocks larger than 4096 bytes, or a stream version older than
  Visual C++ 7.0.
- `truncated`: the container declares more blocks than the file holds. Retrieve
  the complete file.
- `malformed`: the stream directory contradicts itself, for example when two
  streams use one block, or a stream or module record does not fit.

None of these returns a partial module list. When the PDB is readable and
`pe_path` is not, the failure is about the image and
`details.partial_observation` keeps the completed PDB report.

`max_file_bytes` limits the bytes read from each file, not the file size
(default 64 MiB, at most 512 MiB; see the
[read allowance](../../reference/limits-and-recovery.md#static-reader-read-allowance)).
`max_text_bytes` limits the names decoded for one page (default 16 MiB, at most
256 MiB). A refusal gives the size the page needs, or you can select a smaller
`limit`.
