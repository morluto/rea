# V8 code cache inspection

`inspect_v8_code_cache` reads one explicitly selected V8 code cache container as static
bytes: a bytenode `.jsc`, the bytes `vm.Script.createCachedData()` writes, or a cache
carried inside a Node single-executable application or an Electron app. It never executes
the file, never starts a V8 runtime, never installs bytenode, and never invokes a
decompiler.

```bash
rea inspect-v8-code-cache /absolute/path/to/module.jsc --json
rea inspect-v8-code-cache /absolute/path/to/module.jsc --min-string-bytes 8 --json
```

The MCP tool is `inspect_v8_code_cache` with the same inputs and the same retained
Evidence.

## What is read

A V8 code cache is a version-dependent container. This reader recognizes five pinned
layouts with their supported header extents and reports observed header values and
payload bytes.

The [Node v24.22.1 V8 serializer](https://github.com/nodejs/node/blob/v24.22.1/deps/v8/src/snapshot/code-serializer.h#L106-L119)
defines seven little-endian 32-bit words followed by pointer-alignment padding.
Four-byte alignment produces a 28-byte header. Eight-byte alignment produces a
32-byte header with a zero padding word. The reader derives the candidate header
extent from the container length and declared payload length. Each observed word
appears in `header.fields` with its byte offset, value, role, and status.

| Offset         | Role           | Status      |
| -------------- | -------------- | ----------- |
| `0x00`         | magic          | confirmed   |
| `0x04`         | version hash   | inferred    |
| `0x08`         | source length  | confirmed   |
| `0x0c`         | flag hash      | inferred    |
| `0x10`         | build constant | inferred    |
| `0x14`         | payload length | confirmed   |
| `0x18`, `0x1c` | reserved       | unconfirmed |

`confirmed` means the role is demonstrated by the reader's own tests against the producer.
`inferred` means the word's behaviour is consistent with the role but a different producer
could plausibly differ. `unconfirmed` means the word is reported and nothing more is
claimed.

V8 8.8 through 11.7, which Node 16 through 20 embed, define six words instead. The
[Node v20.18.0 V8 serializer](https://github.com/nodejs/node/blob/v20.18.0/deps/v8/src/snapshot/code-serializer.h#L121-L135)
has no build-constant word, so the payload length is the fifth word and the 24-byte
header needs no alignment padding on either pointer width.

| Offset | Role           | Status      |
| ------ | -------------- | ----------- |
| `0x00` | magic          | confirmed   |
| `0x04` | version hash   | inferred    |
| `0x08` | source length  | inferred    |
| `0x0c` | flag hash      | inferred    |
| `0x10` | payload length | confirmed   |
| `0x14` | reserved       | unconfirmed |

The six-word roles come from that source definition. The reader's
six-word fixtures are synthetic. Only the magic and payload-length
relation are confirmed by admission checks on the container itself.
The result explains this in `limitations`.

To check the layout of a cache from an older Node installation, read
`normalized_result.header.header_bytes` and `payload.offset` together.
For example, caches produced from `new vm.Script("1 + 1").createCachedData()`
on macOS arm64 gave these results with `inspect-v8-code-cache`:

| Node version | File bytes | Payload offset | Payload bytes |
| ------------ | ---------- | -------------- | ------------- |
| 20.20.2      | 288        | 24             | 264           |
| 22.23.4      | 336        | 32             | 304           |

Both reported a source length of 5. Its field at offset 8 is still
`inferred` for the six-word layout. Applying the newer layout to the
Node 20 sample would read the reserved zero at `0x14` as the payload
length and miss all 264 bytes.

### Headers with a 32-byte source field

Later V8 15.6 builds widen the source word to 32 bytes. V8 15.6.75.60 still
writes the seven-word header and 15.6.75.113 writes the wide one, so the
major and minor version alone do not select a layout. V8 15.7 adds a trusted
payload length, and V8 15.9 moves both lengths next to the magic. The payload
length includes the trusted part.

| Role                   | [15.6.75.113](https://github.com/v8/v8/blob/15.6.75.113/src/snapshot/code-serializer.h) | [15.8.62.112](https://github.com/v8/v8/blob/15.8.62.112/src/snapshot/code-serializer.h) | [16.0.141.27](https://github.com/v8/v8/blob/16.0.141.27/src/snapshot/code-serializer.h) | Status      |
| ---------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------- |
| magic                  | `0x00`                                                                                  | `0x00`                                                                                  | `0x00`                                                                                  | confirmed   |
| version hash           | `0x04`                                                                                  | `0x04`                                                                                  | `0x0c`                                                                                  | inferred    |
| source field           | `0x08` to `0x27`                                                                        | `0x08` to `0x27`                                                                        | `0x10` to `0x2f`                                                                        | confirmed   |
| flag hash              | `0x28`                                                                                  | `0x28`                                                                                  | `0x30`                                                                                  | inferred    |
| build constant         | `0x2c`                                                                                  | `0x2c`                                                                                  | `0x34`                                                                                  | inferred    |
| payload length         | `0x30`                                                                                  | `0x30`                                                                                  | `0x04`                                                                                  | confirmed   |
| trusted payload length | none                                                                                    | `0x34`                                                                                  | `0x08`                                                                                  | inferred    |
| reserved               | `0x34`                                                                                  | `0x38`, `0x3c`                                                                          | `0x38`, `0x3c`                                                                          | unconfirmed |
| Header bytes           | 56                                                                                      | 60 or 64                                                                                | 60 or 64                                                                                |             |

The reader's tests include caches produced by Electron 45.8.2, 46.0.0-alpha.5
and 46.0.0-beta.7 on macOS arm64. The 60-byte extent comes from the V8 alignment
rule for 32-bit builds and is tested with synthetic headers only.

With V8's `code_cache_source_hash_sha256` flag on, the source field holds a
SHA-256 digest. Its eight words have the role `source_hash`,
`header.source_length` is `null` and `header.producer` is `unknown`. V8 hashes
compile flags and a string header along with the source text, so the digest does
not match the SHA-256 of the source file. With the flag off, the first word holds
the source length and producer flags described below and the other 28 bytes are
zero. The reader tells the two apart by those 28 bytes.

### Admission

Admission requires the V8 magic high half `0xc0de` and a declared payload
that reaches the end of the file from one of these headers:

- 28 or 32 bytes, with the payload length at `0x14`;
- 24 bytes, with the payload length at `0x10`;
- 56, 60 or 64 bytes, with the payload length at `0x30`;
- 60 or 64 bytes, with the payload length at `0x04`.

A header with a trusted payload length also needs that length to fit inside the
payload. A layout that fails this check is not considered.

`ExternalReferenceTable::kSize` accounts for the varying low half of the magic word.
A container that satisfies more than one relation is ambiguous, and the reader refuses it.
A candidate 28-byte header followed by a zero word is ambiguous. A 32-byte header
with a four-byte-truncated payload leaves its zero padding at the same offset as a
28-byte header whose payload begins with that word. The reader refuses that case.
With the payload length at `0x30`, a 56-byte candidate with a zero word at `0x38`
or `0x3c`, and a 60-byte candidate with a zero word at `0x3c`, are refused for the
same reason: each can be a longer header whose payload lost its last bytes. The same
`0x3c` check applies to a 60-byte candidate with the payload length at `0x04`.
The word at `0x38` is V8's checksum, which is zero unless V8 runs with
`verify_snapshot_checksum`. With that flag on, a 60-byte header that lost four
payload bytes can still pass as a 56-byte one.

Header extent describes the retained bytes. The synthetic narrow and six-word
fixtures test reader admission. Runtime compatibility remains unverified for a 32-bit
producer and for a V8 8.8 through 11.7 producer.

`header.source_length` is the producer's recorded source length in UTF-16 code units,
or `null` when the source field holds a digest.
V8's serializer calls the source field the source hash. When it holds a length, the
`header.fields` entry with role `source_length` is at offset 8, or at offset 16 when
the payload length is at `0x04`. Its `value` preserves the raw word, including
producer flags. Use `header.source_length` for the length after masking those flags.

For example, on Node.js 24.24.0, compiling the source `"🍐"` (including
the quotes, with no newline) gives the following results from
`rea inspect-v8-code-cache module.jsc --json` under `normalized_result`.

| Cache producer       | Raw word at offset 8     | `header.producer`  | `header.source_length` |
| -------------------- | ------------------------ | ------------------ | ---------------------- |
| `vm.Script`          | 4                        | `unknown`          | 4                      |
| `vm.compileFunction` | 536870916 (`0x20000004`) | `compile_function` | 4                      |

The source occupies six UTF-8 bytes. The two quotes each contribute one
UTF-16 code unit and the pear character contributes two.

`header.producer` names the producer family from the flag bits in that word. Bit 29
marks `vm.compileFunction` (`compile_function`); bit 30 marks `vm.SourceTextModule`
(`module`). V8 before 13.4, including Node 22, marks a module with bit 31 instead,
which is also reported as `module`. When no flag is present, the producer remains `unknown`:
`vm.Script`, bytenode output and older unflagged function caches cannot be
separated by those bits alone. The source-length mask is `0x1fffffff`, so both
flags sit outside the reported length. This describes the admitted header
profile rather than a version-independent V8 ABI.

## Failed inspection and provenance

After a stable read completes, format and observation-budget refusals retain a
`file-snapshot-hash` partial observation with the selected path, exact SHA-256 and
byte count. This proves which bytes were read; it does not claim the format was
successfully decoded. A refusal before read completion does not invent an identity.
Descriptor cleanup remains owned for retry if finalization fails.

## Embedded byte patterns

`embedded_strings` lists runs of printable ASCII bytes and tabs in the
payload, each with its absolute file offset and byte length. The minimum
run length (`--min-string-bytes`) accepts 4 to 256 bytes and defaults to 4.
Exceeding the `max_strings` count fails without partial success.

For example, `abc` and `def` separated by one tab form a single seven-byte
run even across a file read boundary. Replacing the tab with a newline or
the UTF-8 bytes of `é` leaves two three-byte runs. Neither appears in the
result, and the CLI rejects `--min-string-bytes 3` before inspection.

These are **byte-pattern observations inside serialized V8 heap data, not parsed heap
objects**. A reported run is not proof V8 retained it as a string. A literal that is absent
from the payload is not proof it is absent from the program: V8 may encode a string in a
form the run scan does not surface, and a string can be produced at runtime rather than
retained.

A complete scan can return `truncated: true` on an individual run. For
example, a 4,160-byte run has `bytes: 4160` and `retained_bytes: 4096`.
The `text` field contains the first 4,096 bytes. To locate the entire run
in the original file, start at `offset` and read `bytes` bytes.

`--max-strings` controls the number of runs (default 4,096, maximum 65,536).
Raise it if `resource_constraint` names `max_strings` in `details.limit.parameter`.
Changing this option leaves the per-run text limit at 4,096 bytes.

## Limitations

Every result states these, and they are part of the contract:

- the payload is serialized V8 heap data, not source; no logic is recovered and no
  bytecode is decompiled;
- recovering logic needs a version-pinned V8 decompiler (View8-style) that this tool
  neither provides nor depends on;
- header roles beyond magic, the source field, and payload length are version-dependent
  observations;
- when the source field holds a digest, the source length and producer family are not
  recorded;
- the tool never executes the selected file and never claims recovered source.

## Failure behaviour

These refusals use `unsupported_target` with a specific `details.failure_kind`. Once
the four-byte magic is available, a foreign magic yields `unsupported`. A file that
ends before the 24-byte minimum header yields `truncated` with `details.offset: 0`,
`details.field: "header"`, `details.available_bytes`, and `details.required_bytes: 24`.
Payload-length disagreements, unadmitted header extents, and bytes past the declared
payload yield `malformed`. The stable-read partial observation is retained when
available.

`max_file_bytes` (default 32 MiB, ceiling 64 MiB) is the caller-selected read budget. The
payload SHA-256 is computed over the declared payload, so two containers with the same
payload length and content but different version hashes have different whole-file digests
and identical payload digests.

## Relationship to other tools

- `inspect_binary_layout` reads the surrounding ELF/PE container of a single-executable
  application; it does not decode the embedded code cache.
- A cache embedded in a Node single-executable application or an Electron app must be
  **extracted first**: this reader admits a container whose magic is at byte zero, so
  passing the surrounding ELF/PE executable here returns `unsupported_target`.
  For an Electron archive, pass the extracted cache file to this tool.
  A [Node SEA](../../node-sea.md) with a code cache stores it at
  `__node_sea__/code-cache` under the extraction root. Searching for
  `*.jsc` misses this extensionless file.

  ```bash
  rea extract-artifact ./application --detail complete --json > extraction.json
  root=$(jq -er '.normalized_result.output_root' extraction.json)
  rea inspect-v8-code-cache "$root/__node_sea__/code-cache" --json
  ```

- For a standalone cache, go directly to `inspect_v8_code_cache`.
  `inspect_artifact` can return `target_unavailable` for a valid cache
  because the generic artifact reader does not recognize its format.
  For example, the same `vm.Script.createCachedData()` output can fail
  generic inspection as both `module.jsc` and `module.bin` while
  `rea inspect-v8-code-cache module.jsc --json` reports its header and
  payload. If only the first 20 bytes survive, the dedicated command
  reports a truncated header and the 24-byte minimum.
- This tool is in the same family as `inspect_python_pyc`, `inspect_erlang_beam`, and
  `inspect_kernel_module`: one explicit local file, bounded parsing, no execution.
