# Nuitka compiled Python applications

REA statically inventories Nuitka-compiled Python artifacts: onefile payloads,
standalone dist directories, and the module metadata of compiled module and
accelerated binaries. `inspect_artifact` and `extract_artifact` share the same
reader through CLI and MCP. They read artifact bytes without launching the
application. Python source recovery, payload decryption, and execution are
outside this capability.

## Supported forms

- **Onefile KAX/KAY streams**: the streaming payload layout shipped by Nuitka
  1.9.7 through 4.3.5. `KAX` payloads are uncompressed; `KAY` payloads use one
  global zstd stream or per-file zstd, where per-file entries carry a u32
  archive size and independent frames. Field sets follow the
  carrier dialect and the build parameters, never the version number.
- **Onefile directory tables (TOC)**: the `toc_size`/`body_size` layout exists
  only in a Nuitka develop build (4.4rc12, commit `e241721a`); no stable
  release emits it. Only that commit's 12/16-byte entry variants are
  recognized; a TOC declared by any other build is reported as unsupported,
  not guessed. REA bounds TOC recognition at a fixed 256 MiB allowance;
  a larger TOC stops recognition as a format limit, not a raiseable
  resource budget.
- **Standalone directories**: the CLI directory route annotates the Nuitka
  members inside a plain directory (such as a Nuitka `.dist` output): onefile
  carriers, and compiled modules or accelerated executables whose verifiable
  constants blob is found in the member bytes. The root format stays
  `directory`; facts come from member bytes, not the directory name. Entry,
  runtime and data roles need declared evidence no reader supplies yet, so
  those roles stay unknown.
- **Module and accelerated binaries**: compiled extension modules
  (`.pyd`/`.so`) and accelerated executables report verifiable module
  metadata facts only. `extract_artifact` refuses them explicitly: they carry
  no extractable onefile payload.

A file that merely contains the strings `Nuitka`, `__compiled__` or version
text stays unknown or native; recognition requires byte-level layout or
module-metadata evidence.

## Carriers and platform dialects

Payload carriers confirmed in real products:

- PE `.rdata` and other named sections (Windows default);
- PE `RT_RCDATA` resource 27 (Windows builds up to 4.0.8 only; 4.1.3+ has no
  such resource, and admission reads the actual resource directory);
- ELF `.rodata` sections (Linux default);
- Mach-O named sections such as `__const`, including fat binaries;
- appended file tails, including an overlay placed before a PE certificate
  table: when a signed PE declares a certificate table, the payload ends at
  the declared certificate offset, not at the physical file end. The trailer
  is examined for every container, a recognized PE, ELF or Mach-O image
  included: a payload appended behind such an image lies outside every
  declared section and only the trailer describes it.

Ambiguous carriers are refused: when multiple carrier candidates each look
self-consistent, or the same byte range is confirmed both as Nuitka and as
another supported package without decidable nesting, the result is a format
conflict or an unsupported report, never a silent first match. A stream or
TOC that starts inside the byte range of an already admitted payload is that
payload's member content (an unpacked onefile can hold another Nuitka
image), not a second carrier.

Platform dialects differ in member records:

- POSIX entries carry narrow-byte names plus one flags byte (bit 0
  executable, bit 1 symlink); other flag bits are format errors.
- Windows entries carry UTF-16LE names and no flags byte, so executable and
  symlink facts stay undeclared for those members.
- A per-member CRC32 field exists only in caching builds
  (`--onefile-tempdir-spec="{CACHE_DIR}/..."`). Producers write `crc32 or 1`,
  so a stored 0 means the checksum value is unusable, not an expected 0. TOC
  entries store 0 for no declared checksum. Extraction computes the actual
  CRC32 of selected members and reports `matched`, `not-declared` or
  `mismatched`; mismatches fail unless an explicit record-and-continue policy
  retains the contradiction. A declared CRC32 is also the member's integrity
  claim in the inventory: the occurrence's `hash_status` is `mismatched` when
  the bytes disagree, and under record-and-continue the contradiction is
  recorded while the member stays listed as observed-untrusted.
- Names are at most 4096 characters. Logical paths use POSIX separators and
  derived parent directories carry an undeclared-directory limitation; the
  stored source spelling stays in `source_name`, and non-UTF-8 or oversized
  names keep indexed safe paths with limitations.

Nested packaging is classified by the usual outer-container rule. An outer
PyInstaller or other confirmed format keeps the Nuitka structure as a member.
A confirmed outer Nuitka payload keeps each member it declared as a member:
the member's declaration stays its provenance and its place in the summary,
and a confirmed packaged-Python format in the member's own bytes — itself a
Nuitka product, or a PyInstaller archive — is recorded beside that
declaration in `nested`, with its range inside the member. Neither
confirmation deletes the other.

## Module and constant facts

A constants blob is a stream of chunk records, `[name NUL][u32 size][part]`,
with no header and no terminator. Each part is `[u16 value count][values][end
tag]`, and each value follows Nuitka's `constants_blob_spec.h`, read at 4.3.5:
one ASCII tag byte and the operand the tag fixes. A blob carries no module
table: `.bytecode`, the empty-named `__constants` chunk and `.files` belong to
no module, and every other chunk is one module, named by its chunk.

Each module's constants are published in stored order, by kind and without
loss of representation:

- `text`, `bytes`, `bytearray` and `blob-data` carry their exact bytes as
  hex. Text whose UTF-8 is not strictly decodable keeps `text: null` and its
  bytes.
- `int` is a decimal string. `float` carries its IEEE-754 bytes as the blob
  stores them, little-endian; NaN, the infinities and a signed zero are
  stored as a special value and named in `float_special`, whose bits are the
  canonical encoding of the value it names. `complex` keeps both parts.
- `container` is a kind and an element count: elements, keys and values are
  never expanded. `code-object` keeps its kind, name, line, variable,
  argument and free-variable counts and its flag names; the variable names
  themselves are not published.
- `builtin` is the object the blob names or indexes instead of storing.
- A value Nuitka stores a second time through its `previous` tag is published
  again with `repeats_previous: true`, and spends the representation budget
  again: `representation_bytes` bounds the published constants on top of the
  member paths retained under the same allowance.

`.bytecode` values are never decoded or published, so no code-object count
exists. A value whose tag is outside the 4.3.5 table, or whose operand breaks
the format's rules, stops its chunk at that value: it is published as
`unknown` with its tag and the later values of that chunk are not decoded. A
part that does not close at its end tag ends its chunk the same way, without
a fact for the value that could not be read. In both cases
`constant_decoding.status` becomes `partial`; the module listing is a
separate fact and stays `complete`.

## Limits and recovery

`artifact_limits.nuitka` is a per-call admission group. It applies regardless
of whether the target turns out to be a Nuitka artifact; supplying it does
not assert the format is present. Omitted fields use the defaults below. A
missing `nuitka.expanded_bytes` falls back to a selected global
`artifact_limits.expanded_bytes`; other fields have no global fallback.

| Field                    | Default    | Applies to                                           |
| ------------------------ | ---------- | ---------------------------------------------------- |
| `payload_bytes`          | 536870912  | Payload range reads and the admitted payload span    |
| `member_bytes`           | 536870912  | Individual member content                            |
| `expanded_bytes`         | 2147483648 | Aggregate decompressed work, recognition included    |
| `member_count`           | 100000     | Members admitted per inventory, TOC entries included |
| `metadata_read_bytes`    | 67108864   | Physical metadata reads                              |
| `representation_bytes`   | 268435456  | Retained decoded representation                      |
| `constant_value_bytes`   | 67108864   | A single decoded constant value's representation     |
| `module_count`           | 100000     | Modules admitted per inventory                       |
| `constant_count`         | 1000000    | Decoded constant facts admitted                      |
| `constant_nesting_depth` | 64         | Constant container nesting                           |
| `path_parts`             | 256        | Components per logical path                          |
| `path_nodes`             | 250000     | Path trie nodes retained                             |

Failures carry `details.reader_limit` with the exact parameter, effective
value, units, supported range, required value when known, next-call scope and
`can_increase`. `update_mode` is `parameter`: raise the field on the next
call and retry the same complete artifact; `update_analysis_settings` does
not accept these values and no restart is involved. At the supported maximum
the failure is not retryable by raising that budget. Summary, pagination and
selected extraction do not bypass producing admission, and fixed recognition
allowances such as the 256 MiB TOC ceiling are fixed ceilings, not resource
budgets.

One representation limit is also fixed. An integer whose limb count can
carry more than 1,048,576 decimal digits is never converted, because the
decimal conversion grows with the square of the digit count. That refusal
names the fixed allowance `The Nuitka constant integer digit ceiling` (`limit`
1048576, `unit` `digits`); raising `constant_value_bytes` does not admit it.

Each limit binds where its objects come into being, so raising or lowering
one changes how far the matching step gets. A native image larger than
`metadata_read_bytes` is not examined for Nuitka evidence: its bytes are
still inventoried in full, so it keeps its container format and its coverage
and carries a recognition note that names the parameter. Directory member
annotation reads members within the same `metadata_read_bytes`.
`expanded_bytes` also bounds the decompression done while carriers are
recognized, for candidates that are then rejected as well, and `member_count`
stops a TOC before its surplus entries are read; an allowance that ends
recognition reports `limited` for that parameter instead of a layout.

The walks behind repeated `.bytecode` anchors share one allowance too, sized
by `metadata_read_bytes` and never larger than the image itself, so a crafted
image full of anchor-like bytes stays linear instead of quadratic. Only the
bytes a walk actually examined are charged: a blob whose end is proved before
the allowance runs out is still located, however large the section behind it
is, and a genuine stop names `metadata_read_bytes` as the parameter to raise.

## Workflows

The CLI accepts a plain directory path for standalone dists; MCP reaches
`inspect_artifact` only through an `open_binary` file target (Apple bundle
directories resolve to their entry executable). Directory inventory Evidence
from the CLI can still be paged in MCP by importing it as a file-based view
source. `extract_artifact` targets files with a confirmed onefile payload.

Request `detail: "summary"` for a compact inspection, then page the retained
Evidence with `inspect_analysis_view`: inventory collections select nodes,
occurrences, edges and integrity contradictions, plus Nuitka-specific
`nuitka_modules` and `nuitka_constants` pages, which are refused when the
parent Evidence retains no Nuitka facts. Then extract selected members by
inventory occurrence ID. Full inventory Evidence remains available for export.

```bash
rea inspect-artifact /absolute/path/app.dist --detail summary --json \
  --evidence_output /absolute/path/evidence.json
rea inspect-artifact /absolute/path/app --artifact-limits '{"nuitka":{"member_bytes":1073741824}}' --json
rea extract-artifact /absolute/path/app --json
```

## Explicitly not supported

- Recovering Python source, AST or bytecode from compiled native code, or
  exporting `.pyc` files; constants and module facts are decoded only when
  their boundaries and tags verify, and container elements and code-object
  variable names are counted, never published.
- Decrypting or bypassing commercial protection or data hiding. Protected
  layouts report unknown facts and limitations; a commercial-protection
  refusal path is covered by synthetic fixtures.
- Executing the artifact, launching unpacked entry points, loading compiled
  extensions, or invoking a Python runtime.
- Installing or configuring Nuitka; artifacts are bring-your-own.

## Verification status

This release's claims separate into three evidence classes:

- **Verified against real artifacts**: Nuitka 4.3.5 with CPython 3.13 onefile
  variants (default, caching, archive, non-ASCII data, plain KAX) and
  standalone plus module products on macOS arm64, Linux arm64 and emulated
  amd64 (`python:3.13-slim`, digest-pinned), and Windows x64; PE certificate
  overlays (4.3.5 signed), resource-27 and resource-3 carriers (4.0.8,
  x64/x86), PE archive and caching with 32-bit x86 (4.0.8), and fat Mach-O
  containers. The constants blobs of 58 real binaries, 52 built with Nuitka
  4.3.5 on macOS arm64, Linux arm64 and amd64 and Windows x64 and 6 built
  with 4.0.8 on Windows x64, decode every module chunk exactly to its end
  tag: their 1,044 module constants agree, value by value, with a second
  decoder written from the same upstream source. Twelve value tags occur in
  their module chunks: three text forms, two bytes forms, integers, floats,
  tuples, dictionaries, named builtins and function and module code objects.
- **Upstream source observation**: KAX/KAY field layouts across 1.9.7–4.3.5;
  the 4.1–4.3 resource boundary and 1.9.7–2.7.5 Windows resource shapes,
  accepted from source evidence and no longer re-tested, as is 4.3.5 x86.
- **Synthetic fixtures only**: commercial-protection refusal, symlink-flag
  members (4.3.5 build copies link targets as regular files, so no real
  symlink sample exists), and every TOC layout, the `KAYKAY!` debug head and
  its boundary cases included. The other 26 value tags of the 4.3.5 table are
  covered by fixtures encoded from the upstream writer alone: lists, sets,
  slices, ranges, aliases, complex numbers, large integers, `bytearray`,
  indexed and exception builtins, class and generator-expression code
  objects and the `previous` tag among them. No develop-build (4.4rc12) TOC
  sample is available to the verification lanes, so the TOC reader has not
  been exercised against a real artifact in this release.
- **Not covered**: a stable release TOC (none published); commercial
  protection samples (unobtainable); constants blobs of Nuitka releases
  other than 4.0.8 and 4.3.5 (the tag table is read at 4.3.5, and a tag
  outside it fails closed as unknown); provider-backed deep analysis (this
  capability does not involve providers).

Do not treat unverified ranges as supported; unknown dialects fail closed
with explicit unsupported reports and limitations.

## Real-artifact verification

`npm run verify:nuitka:artifacts` reads locally generated real artifacts
through the built CLI's `inspect-artifact` and `extract-artifact` and asserts
carrier, dialect, CRC, archive-mode, TOC-variant and signature facts per
sample. It downloads nothing and never executes the artifacts.
`scripts/fixtures/nuitka/generate.mjs` builds samples with a pinned Nuitka;
sample sources, platform lanes and environment requirements are listed in
[Nuitka compiled artifacts](../../testing-lanes.md#nuitka-compiled-artifacts).
