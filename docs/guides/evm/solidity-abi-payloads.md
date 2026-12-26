# Solidity ABI payload decoding

`decode_solidity_abi_payload` (CLI `decode-solidity-abi-payload`) decodes EVM
calldata, return data, revert data or one event log with an ABI you select. Both
inputs are local files. It runs offline: no signature database, RPC, wallet or
execution.

```bash
rea decode-solidity-abi-payload /absolute/path/Token.json /absolute/path/revert.hex hex revert_data --json
```

The ABI file can be a JSON ABI array, a Hardhat or Foundry artifact (`abi`), or
solc metadata (`output.abi`). The payload is raw bytes or hex text.

## Choose the role

| Role          | Payload file                    | Also supply                                                    |
| ------------- | ------------------------------- | -------------------------------------------------------------- |
| `calldata`    | Selector followed by arguments  | Nothing                                                        |
| `return_data` | Returned bytes                  | `function`, the called signature, such as `balanceOf(address)` |
| `revert_data` | Bytes returned by a failed call | Nothing                                                        |
| `event_log`   | The log's data, without topics  | `topics`, every topic in order; omit only if the log has none  |

Return data does not say which function produced it, so REA asks instead of
guessing. On the CLI, repeat `--topics` once for each topic:

```bash
rea decode-solidity-abi-payload /absolute/path/Token.json /absolute/path/data.hex hex event_log \
  --topics 0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef \
  --topics 0x0000000000000000000000000000000000000000000000000000000000000001 \
  --topics 0x0000000000000000000000000000000000000000000000000000000000000002 --json
```

## Read the match

`match` is `none`, `unique` or `ambiguous`, and `ambiguous` repeats the last case
as a boolean. `candidates` keeps every matching ABI entry, including those that
fail to decode and entries the ABI repeats. REA does not pick one.

Each candidate records its `abi_index`, `signature` and how it was
`identified_by`:

- `selector` or `topic0`: the identifier computed from the ABI signature matches.
  Four-byte selectors can collide, so a match does not prove which function or
  error was meant.
- `caller_signature`: you named the function.
- `topic_count`: an anonymous event, which has no identifier. These are offered
  only when no named event matches.

`Error(string)` and `Panic(uint256)` are decoded without an ABI entry and have
the source `solidity_builtin`. `panic_reason` explains documented panic codes.

When nothing matches, `unmatched` holds the raw payload and a reason, such as
`unmatched_custom_error`.

## Read the values

`values` lists decoded values in order, each with a path such as
`order.items[1].label`, its ABI type and its byte range in the payload. A
parameter uses its position instead when its name is missing, repeated or not a
valid identifier.

Integers are decimal strings, so no precision is lost. Addresses and bytes are
lowercase hex. A string that is not valid UTF-8 is returned as `invalid_utf8`
hex. A static or dynamic array also has its own row with its `length`.

A value that cannot be decoded has the kind `undecoded` and a reason, and makes
the candidate `malformed`. Other values are still reported.

| Reason                   | Meaning                                             |
| ------------------------ | --------------------------------------------------- |
| `truncated`              | The payload ends before the value                   |
| `offset_out_of_bounds`   | An offset points past the payload                   |
| `length_exceeds_payload` | A declared length does not fit the remaining bytes  |
| `noncanonical_word`      | Unused bits are set, or a `bool` is neither 0 nor 1 |

`notes` reports trailing bytes and unusual padding, which do not make a candidate
malformed.

For events, `indexed` holds the values stored in topics. Strings, bytes, arrays
and tuples are stored there only as hashes, reported as `indexed_hash`; the
original contents cannot be recovered. `topic_count_mismatch` means the event
signature matches but the ABI marks a different number of indexed fields, as when
an ERC-20 `Transfer` declaration is used for an ERC-721 log.

## ABI entries that cannot be used

`abi.rejected` lists what REA could not use, with the entry's index and a
reason. The rest of the ABI is still used. When `part` is `entry`, the whole entry
is unavailable. When it is `outputs`, only the function's return data cannot be
decoded; such a function stays a `return_data` candidate with the status
`outputs_unusable`.

Types must be written as the compiler emits them, such as `uint256` rather than
`uint`. Fixed-point types are not supported.

## Limits

These apply to the next call:

- `max_abi_bytes` (default 16 MiB) and `max_file_bytes` (default 4 MiB) bound the
  two files.
- `max_decoded_words` (default 262,144) bounds the decoded result across all
  candidates, in 32-byte words. ABI offsets can make many values reuse the same
  bytes, so a small payload can expand to a very large result.

Names and types come from your ABI. They are not checked against bytecode, a
contract, a transaction or a chain. To compare with selectors inferred from
bytecode, see the [EVM bytecode guide](evm-bytecode.md).

## Verify against a real compiler

`npm run verify:solidity:abi` uses an existing caller-selected solc 0.8.30 module:

```sh
REA_VERIFY_SOLC_MODULE=/absolute/path/to/solc/index.js npm run verify:solidity:abi
```

It compiles an owned fixture and compares REA's function selectors, error
selectors and event topics with the compiler's own, for all three ABI file
shapes. It does not execute the contract or check decoded payload values.
