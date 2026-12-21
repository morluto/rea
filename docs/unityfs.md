# UnityFS AssetBundle archives

`inspect-artifact` and `extract-artifact` read standalone UnityFS AssetBundle
containers without running Unity or the producer application. Header format
versions 6 through 8 are supported. Version 9 adds a different block-table
layout and is unsupported until independently verified.

## Header and members

Inspection retains the format version, player and engine version strings,
declared size, dataflags, blocks-and-directory table bounds, the producer's
16-byte data hash as declared, and the resolved data-area offset. Desktop
application inspection uses the same header bounds; when its initial file probe
stops before both version strings and the fixed fields, the normal probe budget
applies to the additional bytes.

Members (`CAB-*` SerializedFiles, `.resS` resource streams, shared assets)
retain declared source paths, virtual stream offsets, sizes and raw node flags.
The directory flag identifies directories. `compare_artifacts` compares each
member's declared `source_path` and raw `flags`; its index and offset are
layout. Virtual offsets are not physical carrier locations, so member
`source_location` is null.

Member reads examine only their covering blocks. Uncompressed ranges stream
directly; compressed ranges reuse at most one completed decoded block, and
independent 64 KiB output chunks preserve cache ownership. Carrier freshness is
checked when a member is opened, including when a cached block suffices, and
after its stream completes. Closing the reader cancels and joins outstanding
streams before releasing its descriptor.

## Distinguish an empty file from an empty directory

Use the occurrence's `entry_kind` when comparing the inventory with an
extraction. A zero-byte member with `hash_status: "verified"` can be a
directory. For example, consider a bundle containing a zero-byte node
named `assets` and a separate file named `file.txt`.

| `format_metadata.flags` on `assets` | `entry_kind` | Output of `extract-artifact` in a new directory |
| ----------------------------------- | ------------ | ----------------------------------------------- |
| 0 or 4                              | `file`       | An empty `assets` file and `file.txt`           |
| 1                                   | `directory`  | Only `file.txt`                                 |

Both inventories have `complete` coverage. In the second case no files
lie under `assets`, so extraction succeeds without creating that empty
directory. Keep the inventory to account for such nodes.

## Compression, encryption and malformed input

Data blocks and blocks-info tables compressed with none, LZMA, LZ4 or LZ4HC are
supported. For other compression codes, check which part of the bundle
uses the code. A `verified` hash on the root only confirms that REA hashed
the bundle itself.

For example, inspect a format 8 bundle containing one file, `data.txt`,
with `inspect-artifact --detail complete --json`. With compression code 4
on the blocks-info table, `directory_status` is `unsupported-compression`,
`block_count` is null and there is no row for `data.txt`. With a readable
table and code 4 on the data block instead, `directory_status` is
`available`, `block_count` is 1 and `data.txt` has `hash_status: "unavailable"`.
The root hash is `verified` in both inventories.

UnityFS writers emit one LZMA block for a whole data stream, so a large LZMA
bundle is often one block. A block above the per-decode budget below keeps the
directory: only members inside that block report an `unavailable` read naming
the budget, which this release cannot raise. An LZMA dictionary sizes only
the decoder window, which is bounded by the block's declared output, so a large
dictionary on a small block decodes. A stream may end at its declared size or
with an end marker; any other trailing bytes are malformed.

Bundles declaring asset-bundle encryption keep their header facts but report
unknown directory coverage; no decryption is attempted. The reused 0x200
encryption/padding flag is interpreted by producer revision, and ambiguous
revisions retain unknown layout coverage. Unread block counts and data offsets
are null, never invented zeroes.

When an inventory lists only the root, read `directory_status` alongside
`engine_version` in the root's `format_metadata`. For example, a format 8
bundle with `flags` 579 (`0x243`) can give three different results depending
on the declared revision.

- `2019.4.20f1` gives `encrypted`.
- `0.0.0` gives `unsupported-layout` because the flag meaning is ambiguous.
- `2021.3.32f1c1` uses the bit for padding. A readable directory gives
  `available` and exposes its members.

In the first two cases, `block_count`, `data_start` and `data_hash` are
`null`. The inventory leaves the bundle's contents unknown.

These are malformed-input errors: a declared size that excludes the bundle's
header, directory or data blocks; member byte ranges outside the decoded block stream; and
counts that cannot fit their table. A header cut off by the end of the file,
or a declared size that exceeds the file, is reported as `truncated`; a short
header also reports `details.available_bytes` and `details.required_bytes`.
`required_bytes` is exact when the cut falls inside the eight-byte `UnityFS\0`
signature or after both version strings. When the cut falls inside the player
or engine version string, its NUL terminator has not been read yet, so
`required_bytes` is only a lower bound and the message says `at least`.
Directory and data ranges use the declared bundle extent, so appended carrier
bytes neither replace an end-positioned directory nor become members. Coverage
is then unknown, and a limitation gives their length and starting offset.

## Extract a readable member from a partially readable bundle

If the directory is available but a block uses unsupported compression,
check `hash_status` on each member. For example, suppose `first.txt` fits
in a plain block and `second.txt` occupies a separate block with compression
code 4. Inventory reports `unknown` coverage, with `verified` for the first
member and `unavailable` for the second. Extracting both fails without
publishing either file.

Run `rea inspect-artifact ./sample.bundle --detail complete --json` and
find `first.txt` in the inventory substep. Set `first_id` to that row's
`occurrence_id` and select it alone in a new output directory:

```sh
rea extract-artifact ./sample.bundle --occurrence-id "$first_id" --output-root "$PWD/selected" --json
```

This reads the first member without decoding the second block.

## Resource bounds

These are resource policies, not format maxima.

| Resource                                        | Bound                                                                                  |
| ----------------------------------------------- | -------------------------------------------------------------------------------------- |
| Encoded and decoded directory buffers           | 16 MiB each                                                                            |
| Buffers, parsed rows, entries, path projections | 64 MiB shared admission, reserved before allocation                                    |
| One LZ4 or LZMA decode                          | 64 MiB output and LZMA window, plus its bounded encoded input; plain blocks stream     |
| Active member streams per reader                | 4                                                                                      |
| Archive plaintext work                          | Larger of 256 MiB and 500 × declared bundle size                                       |
| Member I/O operations                           | 4 × the larger of 1,024 and nonempty blocks + directory nodes + readable 64 KiB chunks |

Declared stream bytes, readable logical occurrences (including aliases) and
cumulative block-decode attempts are each charged against the plaintext-work
ceiling. The member-I/O budget admits ordinary passes while bounding repeated
tiny-block reads independently of output bytes. Empty-output blocks retain their
source count and offsets but are removed from member read plans. Unavailable
content is retained as named occurrences with unknown coverage and no invented
content hash.

Use summary delivery and retained inventory views for selected fields, filters
and paging; full Evidence remains available.

## CLI

```sh
rea inspect-artifact assets/hotfix.bundle --detail summary \
  --evidence_output evidence/hotfix.json --json
rea extract-artifact assets/hotfix.bundle --json
```

REA checks the `UnityFS\0` signature regardless of filename, including
`.bundle`, `.ab`, `assets_*` YooAsset bundles and extensionless files.
If the file ends immediately after `UnityFS`, REA can still identify the
container. `inspect-artifact --json` reports `unsupported_target` with
`details.format` set to `unityfs` and `details.failure_kind` set to
`truncated`. The 8 bytes in `details.required_bytes` cover only the
signature including its NUL terminator. Retrieve the complete bundle
before retrying.

## Verification scope

Synthetic fixtures cover format 6–8 layouts, padding independent of header
alignment, directories, malformed tables, allocation admission, overlapping
members, LZMA blocks and malformed LZMA, cancellation inside decoding, paused iteration,
close during I/O, cleanup retry, empty blocks with unsupported codecs, cache
freshness and independent output buffers. Compiled CLI and full/compact MCP
tests cover inventory and extraction.

Public bundles from the UnityPy corpus, pinned to commit
`417d59522a998fdee9a9c2b29fe35f3063222457`, are checked against independent
UnityPy 1.24.2 raw member bytes:

| Bundle             | Unity version         | Result                                                                                     |
| ------------------ | --------------------- | ------------------------------------------------------------------------------------------ |
| `atlas_test`       | 2018.4.11f1, format 6 | Members match (SHA-256 `61ee5afb5f5c64f0a4f65f039d09b2509198363e713423289c895067ac215177`) |
| `banner_1`         | 2018.4.4f1            | Members match                                                                              |
| `char_118_yuki.ab` | 5.6.7f1               | Members match                                                                              |
| `xinzexi_2_n_tex`  | 2017.4.37f1, LZMA     | Unverified for this change (sample not rerun); synthetic LZMA round-trips only             |

UnityPy-produced repacks additionally verify format 7/8, padded and unpadded
front tables, end tables, and LZMA directories. They are library-produced, not
Unity engine executions, and synthetic fixtures alone do not establish real
Unity version coverage. SerializedFile objects, textures and runtime behavior
are outside this reader's verification scope.
