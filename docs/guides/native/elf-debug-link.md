# ELF debug files

`inspect_elf_debug_link` / `inspect-elf-debug-link` answers which separate
debug file one selected local ELF32/ELF64 image names, which GNU build-id that
image carries, and whether one caller-selected file matches that linkage. It
reads the selected files without executing them and does not search the
filesystem or the network.

```bash
rea inspect-elf-debug-link /absolute/path/to/program --json
rea inspect-elf-debug-link /absolute/path/to/program --candidate-path /absolute/path/to/program.debug --json
```

The CLI resolves relative paths against the caller's working directory; MCP requires
absolute filesystem paths. The shared [caller-selected paths](../../reference/mcp-contracts.md#caller-selected-paths)
contract records the exact selections:

```json
{
  "name": "inspect_elf_debug_link",
  "arguments": {
    "path": "/artifacts/program",
    "candidate_path": "/artifacts/program.debug"
  }
}
```

Omit `candidate_path` when the question is only which debug file the image
names. Supply it only for a file you already chose. The tool does not open the
lookup path strings it returns.

## Observations

The inline Evidence result contains the artifact path, SHA-256, and byte
length. `debuglink` reports the `.gnu_debuglink` file name and CRC32.
`debugaltlink` reports the `.gnu_debugaltlink` file name and the build-id
bytes that follow it. `build_id` reports the GNU build-id from `PT_NOTE` and
`SHT_NOTE` tables. The same build-id from both tables is one observation.
Distinct build-ids stay in `ids` and none is selected.
`sources` lists each contributing GNU build-id note with its table kind and
index and the note and descriptor file ranges.
When compressed note storage prevents a complete scan, `build_id.status`
is `unknown`. Readable build IDs and their locations stay in `ids` and
`sources`. The report needs a complete build ID to derive an image build-ID
lookup path or compare against a candidate.

`lookup_paths` lists conventional GNU/Linux strings:

- `/usr/lib/debug/.build-id/xx/rest.debug` from the image GNU build-id
- `<directory>/.debug/<name>` from the debuglink file name
- `/usr/lib/debug/<directory>/<name>` from that same name
- the same build-id directory shape for a `.gnu_debugaltlink` build-id, with
  kind `alt_build_id`

`<directory>` is the directory portion of the caller-supplied image path.
A Windows image path such as `C:\dir\prog` keeps its own separator for the
`.debug` string (`C:\dir\.debug\<name>`), and the global string keeps the
drive letter as a directory (`/usr/lib/debug/C/dir/<name>`), as GDB does.
These strings are not opened. A same-directory `<directory>/<name>` string is
not included. A debuglink name that is empty, `.`, `..`, or contains a slash
or backslash does not produce the two directory strings. File names and lookup
paths are untrusted data. Their text is a byte-preserving Latin1 projection.

`debugdata` reports whether `.gnu_debugdata` is present, its file offset, and
its stored size. The first six bytes are compared with the xz magic
`fd 37 7a 58 5a 00`. The xz payload is not decoded.

With `candidate_path`, `verification.status` is `matches`, `does_not_match`,
or `cannot_verify`. The CRC32 check covers the whole candidate file. The
build-id check compares the image GNU build-id with the candidate GNU
build-id. The `.gnu_debugaltlink` build-id is not that comparison. A mismatch
on either check is `does_not_match`. A match on either check, with no
mismatch, is `matches`. If neither check can run, the status is
`cannot_verify`. `candidate.debug_info` and `candidate.symtab` say whether
those sections are present, and the legacy compressed `.zdebug_info` name
also counts. A section name alone cannot establish that its contents decode.

### Distinguish an alternate lookup path from a candidate match

Check the `kind` of a build-ID path before using it to explain a
verification result. For example, suppose the only link section is
`.gnu_debugaltlink` and its ID equals the GNU build ID in `alt.debug`.

```sh
rea inspect-elf-debug-link program --candidate-path alt.debug --json
```

If `program` has no GNU build-ID note, the report lists an
`alt_build_id` path but returns `verification.status: "cannot_verify"`
with reason `no_comparable_identity`. The candidate ID is available
in `verification.build_id.candidate_hex`, while `binary_hex` is null.

If the image also carries that ID in its own GNU note, the same path
appears twice, with kinds `build_id` and `alt_build_id`. Verification
then reports `matches` based on the image note. The two identical paths
represent different declarations.

### Check what a matching candidate contains

Before using a match for source or symbol lookup, read `candidate.format`,
`candidate.debug_info` and `candidate.symtab`. Two candidates can both
return `verification.status: "matches"` and differ in the information
available for debugging.

For example, when the image supplies only a GNU build-id, a stripped ELF
and a separate debug ELF with that ID both pass the build-id check. The
stripped file can report `absent` for both sections while the debug file
reports `present` for both. When the image supplies only a debuglink CRC32,
even a non-ELF file with that CRC32 passes the linkage check. In that case
`candidate.format` is `null` and both section fields report `not_elf`.
Choose another candidate if you need an ELF with debug information.

### Resolve conflicting linkage checks

An ELF candidate can carry the expected build ID and still fail the
whole-file comparison. For example, suppose `prog.debug` matches both
checks and `long.debug` contains the same bytes followed by one extra
zero byte.

```sh
rea inspect-elf-debug-link linked.elf --candidate-path prog.debug --json
rea inspect-elf-debug-link linked.elf --candidate-path long.debug --json
```

Both results have `verification.build_id.status: "match"`. The second
reports `verification.crc32.status: "mismatch"`,
`verification.status: "does_not_match"` and `reason: "crc32_mismatch"`.
Compare `verification.crc32.expected_hex` and `observed_hex` and check
the candidate's provenance before using it. The mismatch alone cannot
locate the differing bytes.

### Check a malformed name

If `debuglink.reason` is `debuglink_empty_name`, check `debuglink.crc32_hex`.
An empty name makes `debuglink.status` report `malformed`, but the section
can still supply a CRC32. With no image build-id, `lookup_paths` can be
empty even when an explicit `--candidate-path` yields
`verification.status: "matches"`. Check `verification.crc32.status` for
`match` or `mismatch`. If the image supplies neither a CRC32 nor a build-id,
the candidate's observed CRC32 alone leaves the result at `cannot_verify`.

### Check for duplicate debug links

Read `debuglink.status` even when `coverage.status` is `complete`.
Two identical `.gnu_debuglink` sections produce `malformed` with reason
`debuglink_duplicate_section`. REA reports both sections in
`coverage.examined_sections` but leaves the link's `location`, `filename`
and `crc32_hex` null.

For example, an image with one GNU build-id and a single link to
`prog.debug` can have three lookup paths. Duplicating the link section
leaves only the build-id path. The build-id remains available for a
candidate comparison.

### Check candidate size and decoding limits

The candidate is streamed in bounded chunks, so its size is not limited by
`max_file_bytes`. A candidate within `max_file_bytes` is also decoded for its
sections and GNU build-id. A larger candidate is still checked by CRC32 and
SHA-256 over the whole file, but only its ELF header is decoded: its sections
are `unknown` and the build-id check is `unavailable`. A candidate that is
missing, unreadable, or changed while it was read returns
`cannot_verify` with reason `candidate_unreadable` and `candidate: null`; the
image linkage is still reported. A candidate larger than `max_candidate_bytes`
(CLI `--max-candidate-bytes`, default 4 GiB minus 1 byte, up to
`Number.MAX_SAFE_INTEGER`) fails with a `resource_constraint` refusal carrying
`details.limit` while retaining the decoded image linkage in
`partial_observation`. A candidate is decoded with the same
`max_entries` and ELF decoding budgets as the image. When it exceeds one, the
image linkage is still reported, the build-id check is `unavailable` with
reason `candidate_build_id_unknown`, sections that were not decoded are
`unknown`, and the CRC32 check still runs. A symlinked or non-regular
candidate is rejected as invalid input.

A missing named section is observed absence only when section names are
complete. When names are incomplete, a missing section is `unknown`. A
malformed or truncated section is `malformed`, not absence. GNU build-id
absence means the declared note tables had no build-id. It is not proof the
image never carried one.

The section layouts follow the separate debug file description in the GDB
manual: <https://sourceware.org/gdb/current/onlinedocs/gdb.html/Separate-Debug-Files.html>.
`.gnu_debuglink` is a NUL-terminated name, padded to a 4-byte boundary, then a
CRC32 in the image endianness. `.gnu_debugaltlink` is a NUL-terminated name
followed by raw build-id bytes.

## Limits and failures

The image is limited to 64 MiB by default (512 MiB maximum). The same
`max_file_bytes` bounds how much of a candidate is decoded, while
`max_candidate_bytes` (default 4 GiB minus 1 byte, up to
`Number.MAX_SAFE_INTEGER`; requires `candidate_path`) bounds how many candidate
bytes are streamed and hashed. At most
128 note entries are examined by default while reading build-ids (256 maximum),
which admits distribution glibc builds and their SystemTap probe notes. The scan
checks the framing of each entry and decodes GNU build-id payloads. A debuglink
or debugaltlink name longer than 4096 bytes is not copied. A build-id longer
than 256 bytes is not copied. Malformed image ELF headers and exhausted image
note budgets fail without partial success.

If the entire image is compressed with gzip, xz, or zstd,
`inspect-elf-debug-link --json` returns `unsupported_target` with
`details.failure_kind` set to `unrecognized` and `details.format` set to
`elf`. Decompress the image into a separate file and pass that file as
`path`. An xz payload inside an ELF `.gnu_debugdata` section needs no
such preparation for the section and magic checks described above.

This workflow does not execute the image, search for debug files, or use the
network. It does not decode the `.gnu_debugdata` xz payload.
