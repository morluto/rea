# Model file declarations

Use `inspect_model_artifact` (CLI: `inspect-model-artifact`) to inspect a local
GGUF v2/v3 file, a safetensors file or shard index, a PyTorch checkpoint (`.pt`, `.pth`, `.ckpt` or
`.bin`, in the ZIP layout or the legacy `torch.save` layout) or a pickle stream,
including an uncompressed [joblib file](#joblib-files).
Detection uses content, including GGUF byte order, rather than its extension.
REA does not load a model, interpret weights, run inference, unpickle, import
Python, open external-data references or use the network. See
[PyTorch checkpoints and pickle streams](#pytorch-checkpoints-and-pickle-streams).

Little-endian GGUF v2/v3 and big-endian v3 are supported. Big-endian v2 is
refused as "Big-endian GGUF requires version 3". Other versions are refused
with the four version bytes and both UINT32 interpretations, byte order
unknown, rather than inferring big-endian from an unrecognized little-endian
value. A file that begins with the `GGUF` magic, or holds only its first one
to three bytes, but ends before the fixed 24-byte header (magic, version, tensor count and metadata count) fails with
`failure_kind: "truncated"`, `details.format: "model"`, `details.offset: 0`,
`details.field: "header"`, `details.available_bytes`, and
`details.required_bytes: 24`. An unsupported version in a file of at least 8
bytes is still reported as `unsupported`. Once the fixed header is read, a
declared metadata and tensor directory whose minimum extent extends past the
end of the file fails with `failure_kind: "truncated"`, `details.format:
"model"`, `details.offset` at the start of the directory, `details.field:
"directory"`, `details.available_bytes` from that start to the file end and
`details.required_bytes` as the minimum directory extent (13 bytes per metadata
row and 24 bytes per tensor descriptor). A file cut inside a metadata row,
tensor descriptor or metadata array row fails the same way with
`details.field: "directory"` and `details.offset` at the start of the
checked range. A file that ends inside the alignment padding before the tensor data
section reports `details.offset` at the directory end, `details.field:
"tensor_data_offset"`, `details.available_bytes` from that offset to the file
end and `details.required_bytes` as the padding needed to reach the aligned
offset. A tensor whose declared `data_offset` plus derived byte length ends
past the file fails with `details.offset` at the start of the tensor data
section, `details.field` as `tensors.<name>.data_offset`, `details.available_bytes`
from that section start to the file end and `details.required_bytes` as its
declared end relative to that section. Extents that exceed exact host offset
precision remain `malformed`.

If a checkout contains a Git LFS pointer in place of the model, inspection
reports `failure_kind: "unsupported"`. The reason gives the object ID and
declared size in bytes. Materialize the file in your checkout and retry.
REA only reads the selected pointer file. It does not fetch the object or
look in the local LFS cache.

Once the opening JSON brace identifies a safetensors header, a declared header
extent past the end of the file fails with `failure_kind: "truncated"`, `details.format: "model"`,
`details.offset: 0`, `details.field: "header"`, `details.available_bytes`
(the file size) and `details.required_bytes` (the eight-byte length prefix plus
the declared header length). A declared JSON header that fits the file while a
tensor's declared `data_offsets` end extends past it fails the same way with
`details.offset` at the start of the tensor data section, `details.field` as
`tensors.<name>.data_offsets`, `details.available_bytes` from that section start
to the file end and `details.required_bytes` as the declared end offset. A
declared length or offset that exceeds exact host offset precision remains
`malformed`. Otherwise, files with no recognized model prefix, shard index,
Git LFS pointer or opening brace after the length prefix fail as
`unrecognized`. This includes empty files and plain text notes.

```bash
rea inspect-model-artifact /absolute/path/model.gguf --json
rea inspect-model-artifact /absolute/path/model.safetensors --hash full --json
```

The CLI returns complete Evidence inline when it fits the
[agent result budget](reference/limits-and-recovery.md#agent-result-budget).
A large tensor directory can produce a summary with `delivery` metadata even
with `--hash full`. Use `--detail complete` to read `normalized_result.tensors`
inline. To print a summary and save the complete Evidence separately:

```bash
rea inspect-model-artifact /absolute/path/model.gguf \
  --detail summary --evidence_output /absolute/path/model-evidence.json --json
```

## Choosing a safetensors shard

Inspect a local [Hugging Face shard index](https://huggingface.co/docs/transformers/en/models#sharded-checkpoints)
to find which file declares a tensor.

```bash
rea inspect-model-artifact model.safetensors.index.json --detail complete --json
```

For `format: "safetensors-index"`, `normalized_result.shard_index` reports
`tensor_count`, `shard_count` and the declared `metadata.total_size` in bytes
as `declared_total_size` (decimal string, null when absent).
`declared_total_parameters` reports `metadata.total_parameters`, which recent
Transformers versions write. It accepts an unsigned 64-bit integer or its
decimal string and is null when absent. Any other value is null with a
limitation. The UTF-8 JSON object must have a nonempty `weight_map` from tensor names to strings ending
in `.safetensors`, and its opening brace must be within the first nine bytes.
Duplicate keys are rejected. The entire index must fit the header and report
budgets; for a model with tens of thousands of tensors or more, pass a larger
[`max_report_bytes`](#bounds-and-unsupported-inputs). Both hash modes cover only the selected index.

Look up `weight_map.output.weight` in the metadata collection. Each
`SHARD_REFERENCE` row carries the original string and JSON pointer.
Derived `SHARD_TENSOR_COUNT` rows use `shard_counts.<filename>` and group
exact strings. Page these rows through the retained metadata view. If the read stops at a
later mapping, partial Evidence keeps the rows already checked. No
shard is opened. Tensor rows are empty and `totals.parameter_count` and
`totals.tensor_bytes` are null because the index supplies no physical tensor
descriptors.

If `weight_map` maps
`output.weight` to `model-00002-of-00002.safetensors`, run this command
from the model directory.

```bash
rea inspect-model-artifact model-00002-of-00002.safetensors --detail complete --hash full --json
```

Check `normalized_result.tensors` for `output.weight`. The tensor list and
full-file SHA-256 cover only the selected shard. REA does not follow the
index or check whether the other shards are present.

## Identity and reads

The default `hash: "header"` reads only the metadata and tensor directory. The
result records the exact selected path, file size, header length, header SHA-256,
bytes read and read scope. GGUF alignment padding is outside this prefix.
`artifact.sha256` and the Evidence subject are null: a header digest is not a
commitment to the weights. Different files can have identical headers and sizes.
The reported GGUF tensor-data offset follows the aligned tensor directory when
padding is present. For zero-tensor metadata-only files that end at the
directory, it is the directory end; no tensor payload is implied. A partial
alignment gap is rejected as `truncated`. `header_length` still ends at the
directory, before any padding.

For example, compare three GGUF v3 files with zero metadata rows,
zero tensors and the default 32-byte alignment. Each directory ends
at byte 24. Running `rea inspect-model-artifact sample.gguf --json`
on each file distinguishes an absent padding region from a short one.

| File size | Result                             | `tensor_data_offset` |
| --------- | ---------------------------------- | -------------------- |
| 24 bytes  | Accepted at the directory end      | 24                   |
| 28 bytes  | Truncated inside the alignment gap | No completed result  |
| 32 bytes  | Accepted at the aligned boundary   | 32                   |

For the 28-byte file, the message compares whole-file sizes (28 of 32).
The structured error counts bytes from `details.offset: 24`, so
`details.available_bytes` is 4 and `details.required_bytes` is 8.
Both describe the same four-byte shortfall. Recover the original file
before retrying. Adding or removing padding would change the evidence.

`hash: "full"` additionally streams the remaining file bytes through SHA-256.
It returns a full-file digest and Evidence subject, while retaining the same
header digest. It uses bounded buffers and does not interpret tensor data, but
it does read the whole file. Cost therefore grows with file size. For GGUF it
also checks alignment padding, as described under
[facts and selected queries](#facts-and-selected-queries). Both modes
check descriptor and selected-path identity and metadata before completion;
this detects observed replacement or modification, not adversarial modification
that defeats filesystem metadata checks.

If full-file hashing fails or is cancelled after either format's header has
been validated, partial Evidence retains the parsed metadata and tensor directory.
Header coverage is complete; digests and final file identity remain unknown.
Nonzero GGUF padding found before the interruption is kept as a limitation, with
"At least" before the count when some padding was not reached.
Safetensors header parsing is atomic, so interruption before validation does not
expose unvalidated JSON rows.

## Facts and selected queries

GGUF reports version, byte order, alignment, typed metadata, and each tensor's
name, original type ID, dimensions, relative data offset, file offset and derived
byte length. Alignment accepts every positive UINT32 multiple of eight, including
non-powers of two. Partial Evidence retains explicit alignment once validated;
the default alignment becomes known after metadata completes. Cancellation
retains completed declarations with unknown digests and unverified final file
identity.

Metadata keys preserve their spelling and use lowercase ASCII alphanumeric
components separated by dots, underscores or hyphens, including numeric
components such as `general.base_model.0.name`. Hyphens are accepted because
the published llama.cpp v0.7.0 writer emits keys such as
`gpt-oss.context_length` and `wavtokenizer-dec.context_length`, even though the
current
[GGUF specification](https://github.com/ggml-org/ggml/blob/master/docs/gguf.md#standardized-key-value-pairs)
restricts `general.architecture` values to letters and digits. See the pinned
[WAVTOKENIZER_DEC](https://github.com/ggml-org/llama.cpp/blob/620d2225cc436ab0b001e3200e590e3b286ef9ab/gguf-py/gguf/constants.py#L1447)
and [GPT_OSS](https://github.com/ggml-org/llama.cpp/blob/620d2225cc436ab0b001e3200e590e3b286ef9ab/gguf-py/gguf/constants.py#L1466)
architecture names, [context-length key template](https://github.com/ggml-org/llama.cpp/blob/620d2225cc436ab0b001e3200e590e3b286ef9ab/gguf-py/gguf/constants.py#L110),
and [writer method](https://github.com/ggml-org/llama.cpp/blob/620d2225cc436ab0b001e3200e590e3b286ef9ab/gguf-py/gguf/gguf_writer.py#L698-L699).

The specification limits tensor names to 64 bytes. stable-diffusion.cpp
[raises that limit](https://github.com/leejet/stable-diffusion.cpp/blob/master/CMakeLists.txt)
and keeps names such as
`model.diffusion_model.output_blocks.11.1.transformer_blocks.0.attn2.to_out.0.weight`
when it converts a Stable Diffusion checkpoint. REA reads longer names within
the existing header and report allowances. It adds a limitation when a name
is longer than 64 bytes because programs that keep the default ggml limit
cannot load the file.

Scalar metadata is complete. Arrays have declared element types,
counts and at most eight preview elements per array, with an explicit
`preview_complete` flag. This includes tokenizer vocabularies: omitted values
are not silently represented as a complete array. Strings are UTF-8; 64-bit
integer metadata and all shape dimensions use decimal strings without rounding.
Nonfinite floating metadata uses `NaN`, `+Infinity` or `-Infinity` with its
declared float type; negative zero is `"-0"`. Unknown tensor types retain their numeric IDs and null byte
lengths; affected totals and storage validation remain unknown.

Q8_1 (type ID 9) has two released layouts: 40 bytes per 32 elements in
[llama.cpp b1500](https://github.com/ggml-org/llama.cpp/blob/57ad015dc3011b046ed5a23186c86ea55f987c54/ggml-quants.h#L49-L55)
and 36 bytes in the pinned
[modern ggml layout](https://github.com/ggml-org/ggml/blob/da8e2a54b919557b816b1c2beb432ccb766f7ce0/src/ggml-common.h#L242-L253). Both use GGUF v3 and
quantization version 2, so those declarations do not select a storage layout.
REA retains the known type, shape, parameter count and starting offsets, with
`byte_length: null`, `storage_validation: "unknown"`, partial storage/range
coverage and an explicit limitation for nonempty Q8_1 tensors. Per-type and
overall byte totals remain unknown where affected. Padding, the next tensor's
offset and file size do not establish a layout; retained queries preserve the
same uncertainty. Empty Q8_1 tensors still have a derived zero-byte length,
and the known 32-element row-block constraint remains enforced.

K-quantization IDs 10–15 also have incompatible released layouts. The
[b1500 build option](https://github.com/ggml-org/llama.cpp/blob/57ad015dc3011b046ed5a23186c86ea55f987c54/CMakeLists.txt#L88)
`LLAMA_QKK_64` selects `GGML_QKK_64`; the same release's default and
[b3001](https://github.com/ggml-org/llama.cpp/blob/c429b33beb35f13934a4dfbe0c138d30b45e5d54/ggml-common.h)
use 256-element blocks. The
[b1500 structures](https://github.com/ggml-org/llama.cpp/blob/57ad015dc3011b046ed5a23186c86ea55f987c54/ggml-quants.h#L61-L169)
give these source-derived sizes:

| ID  | Stable name | Bytes per 64 elements, K64 | Bytes per 256 elements, K256 | Padded extent for 256 elements, either layout |
| --- | ----------- | -------------------------- | ---------------------------- | --------------------------------------------- |
| 10  | Q2_K        | 24                         | 84                           | 96                                            |
| 11  | Q3_K        | 28                         | 110                          | 128                                           |
| 12  | Q4_K        | 38                         | 144                          | 160                                           |
| 13  | Q5_K        | 46                         | 176                          | 192                                           |
| 14  | Q6_K        | 54                         | 210                          | 224                                           |
| 15  | Q8_K        | 76                         | 292                          | 320                                           |

Both builds write GGUF v3 and quantization version 2. The
[quantizer](https://github.com/ggml-org/llama.cpp/blob/57ad015dc3011b046ed5a23186c86ea55f987c54/llama.cpp#L7430-L7492)
writes `general.file_type` directly from the selected `llama_ftype`, without
encoding the K64 build option. `GGML_QNT_VERSION_FACTOR` is defined in the
header but is not used by this GGUF serialization path. Global file type also
does not identify individual tensor types: the quantizer
[retains unselected tensors](https://github.com/ggml-org/llama.cpp/blob/57ad015dc3011b046ed5a23186c86ea55f987c54/llama.cpp#L7561-L7586).
The [writer pads each payload](https://github.com/ggml-org/llama.cpp/blob/57ad015dc3011b046ed5a23186c86ea55f987c54/ggml.c#L19549-L19565)
to the default 32-byte alignment; the final column shows why even the same file
extents need not distinguish these layouts.
REA preserves each K type's name and enforces the common 64-element row
multiple, which does not establish a storage block size. Nonempty K tensor
lengths and affected totals are unknown, including common modern files.
Empty K tensors still have derived zero-byte storage.

Integer IDs also shifted each time IQ types were added. These released
`ggml.h` snapshots all declare GGUF v3 and quantization version 2:

| Released snapshot                                                                                   | I8 ID | I16 ID | I32 ID |
| --------------------------------------------------------------------------------------------------- | ----- | ------ | ------ |
| [b1500](https://github.com/ggml-org/llama.cpp/blob/57ad015dc3011b046ed5a23186c86ea55f987c54/ggml.h) | 16    | 17     | 18     |
| [b1803](https://github.com/ggml-org/llama.cpp/blob/36e5a08b203542dca53cca4eaf172c5dc4bbc991/ggml.h) | 17    | 18     | 19     |
| [b1871](https://github.com/ggml-org/llama.cpp/blob/bb0c1392479398f9aba86d9ec98db0b95ede6e6d/ggml.h) | 18    | 19     | 20     |
| [b2100](https://github.com/ggml-org/llama.cpp/blob/4aa43fab569215a13495a7f1a0f8afc541b16d03/ggml.h) | 19    | 20     | 21     |
| [b2172](https://github.com/ggml-org/llama.cpp/blob/bd2d4e393b2b7d2a1b2e201058e26017c9728ead/ggml.h) | 20    | 21     | 22     |
| [b2221](https://github.com/ggml-org/llama.cpp/blob/a14679cc30c785e75d38028bae6ec39c6209ddef/ggml.h) | 21    | 22     | 23     |
| [b2253](https://github.com/ggml-org/llama.cpp/blob/4c4cb30736582cacb1a164a9d4bc8e17b1014be7/ggml.h) | 22    | 23     | 24     |
| [b2275](https://github.com/ggml-org/llama.cpp/blob/a33e6a0d2a66104ea9a906bdbf8a94d050189d91/ggml.h) | 23    | 24     | 25     |
| [b2300](https://github.com/ggml-org/llama.cpp/blob/6ea0f010ff6967034528d9e0b8330b9b0f0b7c13/ggml.h) | 24    | 25     | 26     |

[Upstream PR 6050](https://github.com/ggml-org/llama.cpp/pull/6050) later pinned
integer values explicitly. Modern IDs 16–23 mean IQ2_XXS, IQ2_XS, IQ3_XXS,
IQ1_S, IQ4_NL, IQ3_S, IQ2_S and IQ4_XS, respectively. Thus every ID 16–25 has
multiple released meanings. REA keeps its numeric `type_id`, uses
`AMBIGUOUS_<id>` for `type`, and records the released candidate names in a
limitation. Nonempty byte lengths are unknown. Empty declarations still derive
zero-byte storage, while their textual identity remains ambiguous. Type filters
match the reported `AMBIGUOUS_<id>` label. ID 26 remains I32 across these
snapshots; later stable entries retain their existing interpretation. This
does not establish compatibility with every producer fork or future revision.

The inventory does not select a historical layout from model names, global
file types, padding or guessed producer provenance. A source revision together
with its build configuration can establish an external layout fact; these
headers do not carry that identification, and REA currently has no layout
selection input. Authored regression fixtures use the source-derived sizes
above; historical executables were not run.

Safetensors reports the header extent, exact string `__metadata__` values, dtype,
shape and declared data ranges. A null `__metadata__` is treated as omitted;
unknown fields on tensor entries are ignored within the reader's 32-level JSON
nesting limit, while the required dtype, shape and data offsets are still
validated.

A damaged safetensors file returns `unsupported_target` with `details.format`
set to `model`. Check `details.failure_kind` to decide how to recover.

- `malformed` covers duplicate JSON keys, invalid UTF-8, overlapping ranges,
  gaps, trailing unindexed data and byte lengths inconsistent with a known
  dtype and shape. Select a well-formed copy.
- `truncated` covers a recognized header or declared tensor range that extends
  beyond the file. Compare `details.available_bytes` with
  `details.required_bytes` and retrieve the complete file.

When a complete safetensors directory points past EOF or its ranges overlap,
leave gaps or miss trailing bytes, partial Evidence keeps the metadata and
`tensor_declarations`. On truncation, only valid, representable declarations
read through the first failing range are retained. These rows describe the
header only. A null `file_offset` means the range has not been located in the
file. Storage validation remains `not-established`, `tensors` stays empty and
file identity is unverified. If the partial report exceeds the report size
limit, the failure is returned without it.

A form outside the reader's coverage, such as a ZIP archive without a
`<name>/data.pkl` record or a pickle protocol above 5, is `unsupported_target`.
A missing, non-regular or otherwise unusable selected path is `target_unavailable`;
host I/O or resource failures on a valid selection, such as `EMFILE` or `EIO`, are
`execution_failure` with the path and reason in `details.diagnostics`. Empty
tensors and scalar shapes are supported. The reader retains shape dimensions as
exact unsigned 64-bit values, including values above JavaScript's safe-integer
range when a zero extent makes storage empty. Shape products are checked in
declaration order, as in the
[64-bit upstream reader](https://github.com/huggingface/safetensors/blob/e246a2560645b7525f5775669ed816eb57c5bcc8/safetensors/src/tensor.rs#L604-L609);
a later zero does not erase an earlier product overflow. Actual file and data
offsets must still fit exact host offset precision. Packed sub-byte types require whole
byte storage. Unknown dtypes retain declared ranges and an explicit limitation
that shape-to-storage validation is unavailable. Each tensor records
`storage_validation: "consistent" | "unknown"`; `coverage.storage_sizes` remains
partial when that consistency cannot be checked. Tensor filters accept these
`storage_validation` states independently of dtype or name.

Parameter counts and per-type totals are **derived from declarations**, not
measurements of effective parameters or inference behavior. Shared or repeated
weights are not deduplicated. GGUF dimensions retain their original fastest-first
order; safetensors shapes retain JSON order. Safetensors tensor rows use name
order; GGUF rows use directory order. An index identifies a declaration within
its collection and header digest, not tensor contents or a cross-version match.
GGUF supports zero extents and scalar shapes, with at most four dimensions;
known quantized types still require complete blocks in the first dimension.
Unindexed GGUF bytes before, between, or after declared tensor extents,
other than the exact alignment padding before the next extent or the end of
the file, are named in a limitation with their count and starting offset, and
`coverage.tensor_ranges` is `partial`. Bytes at or after an unknown-length
tensor are not named as unindexed, because that tensor may account for them;
a proven gap before it still is.

The [GGUF specification](https://github.com/ggml-org/ggml/blob/cd6d2b75f5d3e4b2f3fe8e8fbc6c8b84ac80e74a/docs/gguf.md)
pads with `0x00` bytes. With `hash: "full"`, nonzero bytes in the padding
before the tensor data, between tensors or after the last tensor are named in a
limitation with their count and first offset, and `coverage.tensor_ranges` is
`partial`. The default `hash: "header"` does not read padding, so its
`complete` tensor ranges do not establish that the padding is empty. Neither
mode checks padding after an unknown-length tensor, such as a nonempty
K-quantized one, because its end is unknown.

For example, with 32-byte alignment, suppose a 16-byte tensor starts at
offset 0 relative to the tensor data section. A second tensor at offset 32
leaves exactly 16 bytes of alignment padding. Moving it to offset 4096
makes the entire 4080-byte gap unindexed. If the data section starts at
file offset 544, the limitation reports offset 560. In this case
`coverage.storage_sizes` can remain `complete` while
`coverage.tensor_ranges` is `partial`. Check both fields when accounting
for the file's bytes.

MCP defaults to a compact summary with counts, selected short headline metadata,
chat-template presence (default or named template content) and derived totals.
A names-only `tokenizer.chat_templates` inventory does not establish template
content. The full type histogram and all rows
remain in complete Evidence. Headline metadata uses short keys/types and scalar
values; long or compound values remain available through explicit metadata
queries. Use the returned `parent_evidence_id`:

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "<parent_evidence_id>"
  },
  "view": {
    "kind": "model-artifact",
    "collection": "tensors",
    "names": ["token_embd.weight", "output.weight"],
    "fields": ["name", "type", "shape", "file_offset", "byte_length"],
    "offset": 0,
    "limit": 32
  }
}
```

To answer a known question in the initial inspection, pass the same selection
without `kind` as `inspect_model_artifact`'s optional `view`, for example
`{"path":"/absolute/path/model.gguf","view":{"collection":"tensors","names":["token_embd.weight"],"fields":["type","shape","file_offset"]}}`.
This returns one selected page with compact model context and retains the full
source Evidence, avoiding another tool call. `view` requires summary delivery;
complete detail and a selection are rejected as conflicting choices.
CLI uses `--view '{"collection":"tensors","names":["token_embd.weight"]}'`
with `--detail summary --evidence_output FILE`.

Call `inspect_analysis_view` with the query object above for further pages. `collection: "metadata"` accepts
exact `keys`, indices, fields and paging; use it for `tokenizer.chat_template`
or tokenizer array previews. `collection: "types"` pages derived storage and
parameter totals and accepts exact `types`. Tensor pages also accept `types`.
Filters intersect; omitted filters mean all recorded rows and empty arrays mean
none. Every row retains its source-scoped index. Names, keys and type labels
follow field selection; `fields: []` returns only indices. Omitted fields return
all recorded columns. Pages fit the analysis-view page byte budget: a page may
end before `limit` and continue via `coverage.next_offset`, while a single row
larger than the budget is returned on its own for transport delivery. Compact
warnings use the shared bounded view budget and
link to complete parent Evidence when messages are omitted. Page offsets count filtered
matches, while row indices retain their original scope. Each page carries source
identity, header coverage, array omissions, unknowns and parent Evidence links.

Pages read historical facts without reopening the model. You can supply
complete Evidence inline or use an `evidence-file` source for a saved record
or bundle. For example, read a tensor directly from the single-record bundle
created by the CLI summary command above:

```sh
rea inspect-analysis-view '{
  "source": {"kind": "evidence-file", "path": "/absolute/path/model-evidence.json"},
  "view": {"kind": "model-artifact", "collection": "tensors",
           "names": ["output.weight"], "fields": ["name", "shape"]}
}' --json
```

For a bundle with multiple records, set `source.evidence_id` to the complete
model record's ID. In the CLI summary reply, use
`summary.normalized_result.parent_evidence_id`. The summary's own ID identifies
a different record. To use a `retained-evidence` source in a new MCP session,
import the bundle with `import_evidence_bundle` first.

The session owns validated indexes until that Evidence is released; there is no
live-file result cache or automatic freshness claim.
Imported reports must retain positional indices and unique names, keys and
type identities; malformed reports return a typed input error before indexing.

## Bounds and unsupported inputs

The reader admits one active inspection per provider. It enforces a 100,000,000
byte header ceiling (safetensors counts its declared JSON bytes separately from
the fixed eight-byte length prefix; GGUF counts the complete header) and a separate
report budget, `max_report_bytes`, before retaining rows or expanding strings.
The budget covers the estimated memory of decoded declarations, the finished
report and the directory of a PyTorch ZIP. It defaults to 32 MiB and accepts at
most 512 MiB. The estimate is several times the size of the file read: the
12.5 MB index of Kimi-K2 (139,644 tensors) needs more than 128 MiB, and 256 MiB
is enough. A refusal names the parameter in `details.limit`, without a required
value because reading stops there. Inspecting that index used about 650 MB of
process memory.
GGUF checks that a declared string leaves room for the minimum framing of
later metadata rows, tensor descriptors and array elements before charging
its report budget. A short checked header range reports `truncated`
before that range is charged. A header that exhausts its report budget
can stop inspection before later tensor data extents are checked.
Numeric products use exact integer arithmetic. GGUF follows its four-dimensional
tensor layout and limits metadata array nesting to 32 frames. Resource refusals
are typed, rather than returned as complete empty inventories. Cancellation
joins descriptor finalization; failed cleanup remains owned for retry.

The pickle walker has two per-call admission limits that apply across every
stream of one file: `max_pickle_opcodes` (default 4,000,000, at most
16,000,000) and `max_pickle_memo_entries` (default 1,000,000, at most
16,000,000). Each opcode may allocate one modeled value, so the opcode limit
bounds memory as well as work. A refusal is `resource_constraint` with
`details.limit` naming the parameter (`control_kind: "parameter"`) and its
effective value; retry with a larger value. Pickle bytes count against the
100,000,000 byte header allowance: the prefix of a legacy or standalone file,
or the uncompressed `data.pkl` record of a ZIP checkpoint.

ONNX, TFLite, Core ML, model execution and conversion are outside this
operation.

## PyTorch checkpoints and pickle streams

REA walks pickle opcodes (protocols 0–5) statically. It never unpickles, imports
a module, calls a callable or constructs an object; every value is a static
model of what loading would build. Detection is by content: a ZIP local header,
or a pickle `PROTO` opcode for protocol 2–5, when the bytes are not a
safetensors length followed by `{`. A protocol 0 or 1 stream is walked inside a
PyTorch ZIP but is not detected as a standalone file.

If the file contains only the `PROTO` marker (`0x80`), the protocol number
is missing. `inspect-model-artifact --json` reports `unsupported_target` with
`details.failure_kind` set to `truncated` and `details.offset` set to `0`.
Retrieve the complete file before checking which protocol it uses. A lone
`0x7f`, for example, does not identify a pickle and is reported as
`unrecognized`.

A file holding only the first one to three bytes of the ZIP local header
signature (`50 4B 03 04`) is reported as `unsupported_target` with
`details.failure_kind` set to `truncated`, `details.field` set to `header`,
`details.available_bytes` set to the file length, and `details.required_bytes`
set to `4`.

A PyTorch ZIP without an end of central directory record whose entries run
past the end of the file is also `truncated`, with `details.format` set to
`zip`. `details.offset` is the record the file ends inside, `details.field` is
`header`, `data` or `directory`, and `details.available_bytes` and
`details.required_bytes` count from that record. For example, a checkpoint cut
100 bytes into a 317-byte first entry reports offset `0`, field `data`, 100
available and 317 required bytes.

`torch.save` writes each entry's size in a data descriptor after the entry's
data. For these entries REA searches the data for a descriptor whose compressed
size matches its position and that is followed by another ZIP record or the end
of the file. It recognizes 32-bit and ZIP64 descriptors, with or without the
optional signature. At the end of the file, an unsigned descriptor must
describe a nonempty entry to establish its boundary. If the scan finds no
descriptor and the end record is missing, the result
is `truncated` with field `data` and no byte counts. The reason states that
where the entry ends is undetermined. This search reads the file up to its end.
A file that ends exactly at an entry boundary, or whose local headers defer
sizes to a ZIP64 extra field, stays `malformed`. So does an archive whose
entries are complete and only the end record is missing or damaged. The check
follows at most one local and one central record per session ZIP member, plus
the end records, and stops when the request is cancelled.

`format` is `pytorch-zip`, `pytorch-legacy` or `pickle`:

- `pytorch-zip`: the archive's single `<name>/data.pkl` record names the
  archive prefix. `pytorch.records` lists `data.pkl`, `version` (or
  `.data/version`), `byteorder`, `.data/serialization_id`, `.format_version`,
  `.storage_alignment`, unreferenced `data/<key>` records and any other record,
  with small text values. REA reads recognized text records up to 4,096 bytes
  and trims their values except for `byteorder`. An inspected `byteorder`
  record must contain exactly `little` or `big`. Values such as `little\n`,
  ` little`, or `Big` are reported as `malformed`. An absent record or one
  skipped because of its size yields `byte_order: null` with a limitation.
  PyTorch exposes a [configurable fallback byte order](https://docs.pytorch.org/docs/stable/notes/serialization.html#torch.serialization.set_default_load_endianness)
  for archives that omit the record. `version` and `alignment` come from the
  `version` and `.storage_alignment` records. `header_length` and
  `header_sha256` cover the uncompressed `data.pkl` record, and header-mode
  `bytes_read` counts the record bytes REA read, not
  ZIP directory reads. Storage bytes are records, so tensor `file_offset` and
  `tensor_data_offset` are `null`, `data_offset` is relative to the storage
  record and `source_offset` is relative to `data.pkl`. A storage that the
  pickle references but the archive lacks, or whose record size differs from
  the bytes its persistent ID declares, is malformed. A TorchScript archive
  can also contain a `constants.pkl` stream and related `constants/<key>`
  storage records. REA skips that stream and its storage records. When the
  stream is present, `coverage.storage_sizes` and `coverage.tensor_ranges`
  are `partial` and a limitation names the stream. Tensor rows from
  `data.pkl` are still reported.
  A ZIP without a `<name>/data.pkl` record stays `unsupported_target`.
- `pytorch-legacy`: the non-ZIP `torch.save` layout of five pickles (magic
  number, protocol version 1001, `sys_info`, data, storage keys), then an
  8-byte element count and the bytes of each storage in key order.
  `byte_order` comes from `sys_info.little_endian`, the header is the five
  pickles, `tensor_data_offset` is the first storage count, and each storage
  and tensor has a file offset. A storage count that disagrees with its
  persistent ID, or storage bytes past the end of the file, is refused.
  Only the first `torch.save` in the file is read. A limitation gives the
  number of bytes after it, unless a storage has an unknown element size.
- `pickle`: any other protocol 2–5 stream. Only the first stream is read;
  trailing bytes are noted. A standalone pickle has no storage bytes, so
  storage sizes and tensor file offsets are unknown. [Joblib files](#joblib-files)
  also have this format.

`pickle.streams` records each stream's role, record or file offset, length,
protocol, opcode count, persistent IDs and values left on the stack at
`STOP`. `pickle.opcodes` counts each opcode. `pickle.references` lists every
`GLOBAL`, `STACK_GLOBAL`, `INST`, `OBJ`, `REDUCE`, `NEWOBJ`, `NEWOBJ_EX`, `BUILD`
and `EXT1`/`EXT2`/`EXT4` in stream order, with its offset (a file offset, or an
offset inside the stream's archive record) and `module.name`. A call or
`BUILD` names its callable when the stream states it as a global, including
through the memo; otherwise `name` is `null`. `BUILD` names the callable that
produced the object it updates. An `EXT1`, `EXT2` or `EXT4` opcode states its
callable by copyreg extension code instead of by name; that reference, and
the calls and `BUILD` that use its result, carry the code as
`extension_code`. Older Evidence omits it. `pickle.callables` groups
references by name, or by extension code for a callable stated only by code,
with counts and the first offset.

`allow_listed` marks the callables PyTorch's own writer emits to rebuild
tensors and state dicts: `collections.OrderedDict`, `torch.Size`, the tensor
rebuild functions of torch 2.12's restricted loader (`torch._utils._rebuild_tensor_v2`,
`_rebuild_tensor_v3`, `_rebuild_tensor`, `_rebuild_parameter`,
`_rebuild_parameter_with_state`, `_rebuild_qtensor`, `_rebuild_sparse_tensor`,
`_rebuild_nested_tensor`, `_rebuild_meta_tensor_no_storage`,
`_rebuild_wrapper_subclass` and the two `_rebuild_device_tensor_from_*`
functions) and `torch._tensor._rebuild_from_type_v2`, the `torch.<Type>Storage`
classes and `torch.storage.UntypedStorage`, the `torch.<dtype>` global of each
dtype `torch.save` serializes, and the other arguments those functions take:
`torch.Tensor`, `torch.serialization._get_layout` and the `torch.per_*`
quantization schemes. For every other name, a limitation states
that loading the file with an unrestricted unpickler would import or call it.
A separate limitation lists the extension codes the stream uses. An unpickler
resolves each code through its process's copyreg registry or cache and refuses
an unknown code. The stream alone cannot identify the registered object.

In `pickle.references`, an `EXT1`, `EXT2` or `EXT4` row records a lookup
of the registered object. A `REDUCE` row with the same `extension_code`
records a separate request to call it. The reference count in
`pickle.callables` includes both kinds of observations, so it cannot
serve as a call count.

Unpicklers refuse an extension code of 0, and read an `EXT4` code of 2^31 or more as negative and
refuse it too; REA reports both as malformed.
This is an observation of what the stream states, not a malware verdict: an
allow-listed name is not proof of safety, and a foreign name is not proof of
intent.

Tensor rows come from `_rebuild_tensor_v2`, `_rebuild_tensor_v3` and
`_rebuild_tensor` calls whose arguments state a storage persistent ID, offset,
shape and stride, including those wrapped by `_rebuild_parameter` and those
`_rebuild_from_type_v2` rebuilds as a plain `torch.Tensor`, which is how
`torch.save` writes a tensor with Python attributes, such as an `nn.Buffer`
in a saved module. `type` is the
storage dtype (for example `float32`, `bfloat16`) or, for an unknown storage
class, its name with unknown byte lengths. `torch.save` writes dtypes without a
typed storage class, such as `float8_e4m3fn`, `uint16` and `complex32`, through
`torch.storage.UntypedStorage`, whose elements are bytes, and a
`_rebuild_tensor_v3` call whose last argument is the dtype global. Such a row's
`type` is that dtype, or its global name with unknown byte lengths when the
dtype is unknown; its offset and stride count elements of that dtype.

For `_rebuild_qtensor`, REA reads `qint8`, `quint8` and `qint32` storage with
per-tensor or per-channel affine quantization. A slice retains its byte offset
and the span implied by its shape and stride. For example, a contiguous
two-by-three `qint32` weight at storage offset 2 starts at byte 8 and spans
24 bytes. Per-channel scale and zero-point tensors keep their own rows.
The checks cover storage ranges only. REA does not dequantize weights or
validate the numerical calibration parameters.

`byte_length` is the storage span the shape and stride cover, and an extent
past the storage's declared size is malformed. A tensor is
named by its key path from the pickled root, joined with `.`, when every step
is a string or integer dict key, `OrderedDict` key or list index and no
container on the path is shared; `json_pointer` then gives the exact path.
Other tensors are named `#<index>` with a `null` pointer, and a key path that
collides with another row is treated the same way. A tensor found only in a
mapping key also has a `null` pointer. A unique value path stays usable when its
tensor also appears in a key. A rebuild call whose
arguments cannot be read has no row; `coverage.storage_sizes` and
`coverage.tensor_ranges` are then `partial`. Packed or unrecognized quantized
tensors, along with sparse, nested, meta, subclass and device tensors, remain
unread, as does a `_rebuild_from_type_v2` call for another type or rebuild
function. A limitation names the rebuild functions and counts their calls, and
both coverage fields are `partial`. Tensors stored in the attributes of a plain
tensor also have rows, with a `null` pointer. Tensors stored inside unread ones, such as a
sparse tensor's indices and values, keep their own rows. A protocol 0 integer longer than
an exact 64-byte long is reported as unknown rather than converted. `pytorch.storages` lists every
storage persistent ID in the data pickle, whether or not a tensor uses it, with
its key, class, dtype, location, element count, byte length and record or file
offset. Each one must have its storage bytes in the archive or legacy file.

Malformed opcodes, truncated streams and memo misuse are refused as target
failures (`unsupported_target`) with `details.failure_kind` `malformed` or
`truncated` and `details.offset`: a file offset, or, inside a ZIP, an offset in the record that
`details.field` names. The MCP summary keeps `pickle.streams`,
`pickle.callables`, a reference count, a storage count and the first 16
`pytorch.records` with `record_count` and `records_omitted`; complete Evidence
keeps every reference, record and storage. If full-file hashing fails or is
cancelled, the partial observation keeps the completed tensors, `pickle` and
`pytorch` facts. A PyTorch ZIP is read under the session ZIP member count,
`artifact.member_count`. Format references:
[pickletools opcodes](https://github.com/python/cpython/blob/v3.13.0/Lib/pickletools.py),
[torch.serialization](https://github.com/pytorch/pytorch/blob/v2.5.0/torch/serialization.py).

Format references: [GGUF specification](https://github.com/ggml-org/ggml/blob/da8e2a54b919557b816b1c2beb432ccb766f7ce0/docs/gguf.md),
[ggml tensor layouts](https://github.com/ggml-org/ggml/blob/da8e2a54b919557b816b1c2beb432ccb766f7ce0/src/ggml-common.h),
[safetensors format](https://github.com/huggingface/safetensors/tree/e246a2560645b7525f5775669ed816eb57c5bcc8#format).

### Joblib files

`joblib.dump`, which is often used to save scikit-learn models, writes a pickle
with the bytes of each NumPy array placed between its opcodes. REA reads the
shape, dtype and alignment that joblib records for an array and skips that many
bytes, as `joblib.load` does. This covers current joblib files, files written
before joblib added alignment padding, and files from the copy of joblib that
older scikit-learn releases included.

```bash
rea inspect-model-artifact model.joblib --detail complete --json
```

`format` is `pickle`. Skipped arrays have no tensor rows. A limitation gives
their number, total bytes and the file offset of the first one, and
`coverage.storage_sizes` and `coverage.tensor_ranges` are `partial`. Each array
starts after a `BUILD` row for `joblib.numpy_pickle.NumpyArrayWrapper` in
`pickle.references`. Any unpickler other than joblib's would read the skipped
bytes as opcodes, and `pickle.references` does not show what they would do.

joblib saves an array of Python objects, or of NumPy's `StringDType`, as a
separate pickle inside the file. REA walks it too. It has its own row in
`pickle.streams`, with a `file_offset` inside the first stream, and its
callables are listed with the others.

A file that ends inside an array is `truncated`, with `details.field` set to
`array_data`. An array whose dtype or shape does not state its size is
`unsupported`. Array bytes count toward the 100,000,000 byte header allowance.
Files written with `compress` are not recognized; save the model again without
it.

Format reference:
[joblib numpy_pickle](https://github.com/joblib/joblib/blob/1.6.0/joblib/numpy_pickle.py).
