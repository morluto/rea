# FAISS flat indexes

Use REA to check whether the dimensions and metric of a stored FAISS index
match the retrieval pipeline you expect. REA recognizes the bytes even if
the file has no `.faiss` extension. You can inspect it without installing FAISS.

```sh
rea inspect-artifact ./vectors.faiss --detail complete --json
```

For MCP, call `inspect_artifact` with the same file.

```json
{ "path": "/data/vectors.faiss", "detail": "complete" }
```

Find the inventory occurrence whose `logical_path` is `.`. Its
`format_metadata` for a 3-dimensional index with two vectors looks like this.

```json
{
  "kind": "faiss-flat",
  "tag": "IxF2",
  "index_type": "IndexFlatL2",
  "dimensions": 3,
  "vector_count": 2,
  "is_trained": true,
  "metric": "squared-l2",
  "metric_type": 1,
  "float_count": 6,
  "payload_offset": 45,
  "payload_bytes": 24
}
```

`IndexFlatL2` (`IxF2`) uses squared Euclidean distance. `IndexFlatIP`
(`IxFI`, metric type `0`) uses inner product. The latter only gives cosine
similarity when the query and stored vectors have unit norm. The header
cannot establish normalization, the embedding model or the source documents.

## Scope

REA supports standalone little-endian files with a 64-bit element count.
The format reader checks the 45-byte header against the file size. The
stored float count must equal `dimensions × vector_count`, with four bytes
per float and no trailing bytes. An empty index can have a zero-byte payload.

The reader exposes no vector members and does not interpret float values.
Normal artifact hashing can still read the whole file. IVF indexes, wrappers
and other flat metrics are outside this format.
