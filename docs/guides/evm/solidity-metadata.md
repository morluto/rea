# Solidity metadata verification

`verify_solidity_metadata` (CLI `verify-solidity-metadata`) checks whether a
local metadata JSON file is the one committed to by the CBOR trailer at the end
of selected EVM bytecode. It runs offline: no engine, execution, IPFS or Swarm
access, and no source retrieval.

```bash
rea verify-solidity-metadata /absolute/path/runtime.hex hex /absolute/path/metadata.json --json
```

Supply the metadata exactly as the compiler emitted it (the `metadata` string of
Standard JSON output). Reformatting it or adding a final newline makes a
different file.

## Verdict

`binding.status` is `match`, `mismatch` or `unverified`. For a `match` or
`mismatch`, `recorded` is the commitment found in the bytecode and `computed`
is the IPFS UnixFS hash of the supplied file. `computed` is `null` for every
`unverified` result; `recorded` is also `null` for `no_decoded_trailer`,
`no_commitment` and `multiple_commitments`.

| `binding.reason`                 | Meaning                                          |
| -------------------------------- | ------------------------------------------------ |
| `no_decoded_trailer`             | No metadata trailer could be decoded             |
| `no_commitment`                  | The trailer records no content hash              |
| `multiple_commitments`           | More than one content hash is recorded           |
| `unsupported_scheme`             | A Swarm commitment (`bzzr0`, `bzzr1`)            |
| `unrecognized_commitment`        | The IPFS value is not a SHA-256 multihash        |
| `metadata_exceeds_admitted_size` | Over 45,613,056 bytes, which needs a deeper tree |

The result also carries the decoded trailer, described in the
[EVM bytecode guide](evm-bytecode.md).

A match shows only that the file's bytes have the recorded hash. It does not
verify source code, compilation, deployment or who produced either file.

`max_file_bytes` (default 4 MiB) and `max_metadata_bytes` (default 16 MiB)
apply to the next call.

## Map bytecode PCs to source

`map_solidity_source` (CLI `map-solidity-source`) turns byte program counters
(PCs) into Solidity source positions. It reads the source map in a local solc
Standard JSON output file and runs offline: it does not compile, execute, or
fetch sources.

```bash
rea map-solidity-source /absolute/path/output.json contracts/Vault.sol Vault deployed \
  --pcs 0 --pcs 412 \
  --sources '[{"name":"contracts/Vault.sol","path":"/project/contracts/Vault.sol"}]' \
  --json
```

Compile with `metadata`, `evm.bytecode` and `evm.deployedBytecode` in
`outputSelection`. For a Hardhat or Foundry build-info file, save its `output`
object as a separate file first.

`creation` and `deployed` have different maps, bytecode and generated sources,
so choose the one your PCs come from. PCs refer to the bytecode in the file. A
deployed contract can differ from it, and no on-chain code is compared.

Pass `--expected-sha256` (MCP `expected_sha256`) from a trusted build record
to pin the exact Standard JSON output. `artifact_binding: matched` confirms
that the file has that digest and a mismatch stops the call before decoding.
`association: aligned` describes the instruction and entry counts.

### Status of each PC

| `status`                | Meaning                                                   |
| ----------------------- | --------------------------------------------------------- |
| `mapped`                | The selected map associates the instruction with a source |
| `compiler_internal`     | The compiler recorded no source for the instruction       |
| `truncated_instruction` | The bytecode ends inside this PUSH, so no source is shown |
| `not_instruction_start` | The PC is inside PUSH data; see `instruction.start_pc`    |
| `beyond_map`            | Data after the mapped code, such as the metadata          |
| `out_of_range`          | The PC is past the end of the bytecode                    |
| `unknown_source_id`     | The source ID is not in the file                          |
| `invalid_entry`         | The source map entry is malformed                         |
| `association_mismatch`  | The map has more entries than the code has instructions   |

`span` holds byte offsets into the UTF-8 source, not character offsets.
`source.kind` is `original` or `generated` (compiler-written Yul). If
`generated_sources` is `not_reported`, the output has no generated-source list:
recompile with `evm.bytecode.generatedSources` and
`evm.deployedBytecode.generatedSources`. Older compilers do not emit one. A file
in which two sources share an ID is refused, because a position could belong to
either.

### Lines and snippets

Supply source files with `sources` to get lines and snippets. Use an absolute
path for each file. REA compares each file with the literal content or IPFS
hash in the compiler metadata:

- `verified`: the bytes match.
- `mismatch`: the file differs, so no line or snippet is shown.
- `unverified`: no comparison was possible; `reason` says why.

Generated sources need no file because the compiler output contains their text.
`source.span_status: verified` requires valid source bytes and a matching
compiler-output digest. Without a pin, eligible lines and snippets are
candidates marked `association_unverified`. Other values explain a missing
snippet.

The selected source map supplies these positions. Optimized and viaIR maps can
be coarse, and viaIR output can report a modifier depth of 0 even where a
modifier applies.

`max_artifact_bytes` (default 64 MiB), `max_source_bytes` (default 4 MiB per
file) and `max_snippet_bytes` (default 240) apply to the next call.

If the compiler output would not fit in REA's memory, the tool stops before
parsing it and reports the estimated and available bytes. Compile with a
narrower `outputSelection`, or restart REA with a larger
`--max-old-space-size`.
