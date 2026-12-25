# PyTorch DCP metadata producer oracle

`oracle.json` holds inert `.metadata` pickle bytes emitted by **PyTorch
2.12.1** (`torch.distributed.checkpoint.save`), encoded as base64 so no binary
fixture is committed. It covers two cases:

- `single-chunk`: `float32` 2-D, `bfloat16` 1-D, `float16` scalar (`[]`),
  `int64` zero-length (`[0, 4]`), and a `BytesStorageMetadata` entry (`step`).
- `two-chunk`: a `float32` `[4, 3]` tensor split into two `[2, 3]` chunks
  through a custom `DefaultSavePlanner`, plus a `BytesStorageMetadata` entry.

Expected fields come from `FileSystemReader.read_metadata()`. Because
`read_metadata()` assigns a fresh random `load_id` when loading, `produce.py`
records the `load_id` actually stored in `.metadata` (`null`) so the oracle
matches the file bytes verbatim. No `.distcp` shard files are included.

CI runs the recorded bytes without Python or PyTorch. Regenerate intentionally
with a user-owned PyTorch environment:

```sh
python3 tests/fixtures/dcp-producer/produce.py
python3 tests/fixtures/dcp-producer/produce.py --check
```
